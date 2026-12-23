use axum::extract::State;
use axum::response::sse::{Event, KeepAlive, Sse};
use futures::stream::{self, Stream};
use std::convert::Infallible;
use std::time::Duration;
use crate::auth::SessionAuth;
use crate::error::AppError;
use crate::AppState;

pub async fn sse(
    State(state): State<AppState>,
    auth: SessionAuth,
) -> Result<Sse<impl Stream<Item = Result<Event, Infallible>>>, AppError> {
    let rx = state.tx.subscribe();
    let stream = stream::unfold((rx, state.pool, auth.session_hash), |(mut rx, pool, hash)| async move {
        loop {
            let event = match rx.recv().await {
                Ok(event) => event,
                Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => continue,
                Err(tokio::sync::broadcast::error::RecvError::Closed) => return None,
            };
            let active: Result<(bool,), _> = sqlx::query_as(
                "SELECT EXISTS(SELECT 1 FROM dashboard_sessions s \
                 JOIN dashboard_users u ON u.user_id = s.user_id \
                 WHERE s.token_hash = $1 AND s.expires_at > now() AND NOT u.disabled)"
            ).bind(&hash).fetch_one(&pool).await;
            match active {
                Ok((true,)) => match Event::default().json_data(&event) {
                    Ok(event) => return Some((Ok(event), (rx, pool, hash))),
                    Err(error) => tracing::error!(%error, "stream event serialization failed"),
                },
                Ok((false,)) => return None,
                Err(error) => {
                    tracing::error!(%error, "stream session check failed");
                    return None;
                }
            }
        }
    });

    Ok(Sse::new(stream).keep_alive(
        KeepAlive::new().interval(Duration::from_secs(15)).text("keepalive"),
    ))
}
