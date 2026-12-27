use argon2::password_hash::{PasswordHash, PasswordHasher, PasswordVerifier, SaltString};
use argon2::Argon2;
use axum::extract::{Path, State};
use axum::http::{header, HeaderMap, HeaderValue};
use axum::response::IntoResponse;
use axum::Json;
use serde::Deserialize;
use serde_json::{json, Value};
use uuid::Uuid;

use crate::auth::{generate_token, hash_token, ApiAuth, SessionAuth};
use crate::error::AppError;
use crate::AppState;

pub const COOKIE_NAME: &str = "__Host-pak_session";
const SESSION_SECONDS: i64 = 8 * 60 * 60;

pub fn require_origin(headers: &HeaderMap, state: &AppState) -> Result<(), AppError> {
    let origin = headers.get(header::ORIGIN).and_then(|v| v.to_str().ok());
    if origin != Some(state.dashboard_origin.as_str()) {
        return Err(AppError::Unauthorized("invalid request origin"));
    }
    Ok(())
}

fn validate_credentials(username: &str, password: &str) -> Result<(), AppError> {
    if username.is_empty() || username.len() > 64 ||
        !username.bytes().all(|c| c.is_ascii_alphanumeric() || b"._-".contains(&c)) {
        return Err(AppError::BadRequest("invalid username".into()));
    }
    if password.len() < 12 || password.len() > 256 {
        return Err(AppError::BadRequest("password must be 12 to 256 bytes".into()));
    }
    Ok(())
}

fn password_hash(password: &str) -> Result<String, AppError> {
    let salt = SaltString::generate(&mut rand::rngs::OsRng);
    Argon2::default().hash_password(password.as_bytes(), &salt)
        .map(|hash| hash.to_string())
        .map_err(|error| {
            tracing::error!(%error, "password hashing failed");
            AppError::Internal("password hashing failed".into())
        })
}

#[derive(Deserialize)]
pub struct LoginRequest {
    username: String,
    password: String,
}

pub async fn login(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(request): Json<LoginRequest>,
) -> Result<impl IntoResponse, AppError> {
    require_origin(&headers, &state)?;
    if request.username.len() > 64 || request.password.len() > 256 {
        return Err(AppError::Unauthorized("invalid credentials"));
    }
    let _permit = state.login_limit.try_acquire()
        .map_err(|_| AppError::Internal("login temporarily busy".into()))?;
    let mut tx = state.pool.begin().await?;
    let row: Option<(Uuid, String, String, bool, Option<chrono::DateTime<chrono::Utc>>)> =
        sqlx::query_as(
            "SELECT user_id, password_hash, role, disabled, locked_until FROM dashboard_users \
             WHERE lower(username) = lower($1) FOR UPDATE"
        ).bind(request.username.trim()).fetch_optional(&mut *tx).await?;
    let Some((id, hash, role, disabled, locked_until)) = row else {
        drop(tx);
        let password = request.password;
        tokio::task::spawn_blocking(move || password_hash(&password))
            .await.map_err(|_| AppError::Internal("password hashing task failed".into()))??;
        return Err(AppError::Unauthorized("invalid credentials"));
    };
    let password = request.password;
    let valid = tokio::task::spawn_blocking(move || {
        PasswordHash::new(&hash).ok()
            .is_some_and(|parsed| Argon2::default().verify_password(password.as_bytes(), &parsed).is_ok())
    }).await.map_err(|error| {
        tracing::error!(%error, "password verification task failed");
        AppError::Internal("password verification failed".into())
    })?;
    if disabled || locked_until.is_some_and(|time| time > chrono::Utc::now()) {
        return Err(AppError::Unauthorized("invalid credentials"));
    }
    if !valid {
        sqlx::query(
            "UPDATE dashboard_users SET failed_logins = failed_logins + 1, \
             locked_until = CASE WHEN failed_logins + 1 >= 5 THEN now() + interval '15 minutes' \
                                 ELSE locked_until END WHERE user_id = $1"
        ).bind(id).execute(&mut *tx).await?;
        tx.commit().await?;
        return Err(AppError::Unauthorized("invalid credentials"));
    }
    sqlx::query("UPDATE dashboard_users SET failed_logins = 0, locked_until = NULL WHERE user_id = $1")
        .bind(id).execute(&mut *tx).await?;
    let token = generate_token();
    sqlx::query(
        "INSERT INTO dashboard_sessions (token_hash, user_id, expires_at) \
         VALUES ($1, $2, now() + ($3 * interval '1 second'))"
    ).bind(hash_token(&token)).bind(id).bind(SESSION_SECONDS).execute(&mut *tx).await?;
    tx.commit().await?;
    let cookie = format!("{COOKIE_NAME}={token}; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age={SESSION_SECONDS}");
    let mut response_headers = HeaderMap::new();
    response_headers.insert(header::SET_COOKIE, HeaderValue::from_str(&cookie)
        .map_err(|_| AppError::Internal("invalid session cookie".into()))?);
    Ok((response_headers, Json(json!({ "username": request.username.trim(), "role": role }))))
}

pub async fn logout(
    State(state): State<AppState>,
    auth: SessionAuth,
    headers: HeaderMap,
) -> Result<impl IntoResponse, AppError> {
    require_origin(&headers, &state)?;
    sqlx::query("DELETE FROM dashboard_sessions WHERE token_hash = $1")
        .bind(&auth.session_hash).execute(&state.pool).await?;
    let mut response_headers = HeaderMap::new();
    response_headers.insert(header::SET_COOKIE, HeaderValue::from_static(
        "__Host-pak_session=; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=0"
    ));
    Ok((response_headers, Json(json!({ "ok": true }))))
}

pub async fn current(auth: SessionAuth) -> Json<Value> {
    Json(json!({ "username": auth.username, "role": auth.role }))
}

pub async fn list(State(state): State<AppState>, _auth: ApiAuth) -> Result<Json<Value>, AppError> {
    let rows: Vec<(Uuid, String, String, bool)> = sqlx::query_as(
        "SELECT user_id, username, role, disabled FROM dashboard_users ORDER BY lower(username)"
    ).fetch_all(&state.pool).await?;
    let users: Vec<Value> = rows.into_iter().map(|(id, username, role, disabled)|
        json!({ "user_id": id, "username": username, "role": role, "disabled": disabled })
    ).collect();
    Ok(Json(json!({ "items": users })))
}

#[derive(Deserialize)]
pub struct CreateUser {
    username: String,
    password: String,
    role: String,
}

fn validate_role(role: &str) -> Result<(), AppError> {
    if ["viewer", "operator", "admin"].contains(&role) { Ok(()) }
    else { Err(AppError::BadRequest("invalid role".into())) }
}

pub async fn create(
    State(state): State<AppState>,
    _auth: ApiAuth,
    Json(request): Json<CreateUser>,
) -> Result<Json<Value>, AppError> {
    let username = request.username.trim().to_owned();
    validate_credentials(&username, &request.password)?;
    validate_role(&request.role)?;
    let hash = tokio::task::spawn_blocking(move || password_hash(&request.password))
        .await.map_err(|_| AppError::Internal("password hashing task failed".into()))??;
    let id = Uuid::new_v4();
    let result = sqlx::query("INSERT INTO dashboard_users (user_id, username, password_hash, role) VALUES ($1, $2, $3, $4)")
        .bind(id).bind(username).bind(hash).bind(request.role).execute(&state.pool).await;
    if let Err(sqlx::Error::Database(error)) = &result {
        if error.is_unique_violation() {
            return Err(AppError::BadRequest("username already exists".into()));
        }
    }
    result?;
    Ok(Json(json!({ "user_id": id })))
}

#[derive(Deserialize)]
pub struct EditUser {
    role: String,
    disabled: bool,
    password: Option<String>,
}

pub async fn edit(
    State(state): State<AppState>,
    _auth: ApiAuth,
    Path(id): Path<Uuid>,
    Json(request): Json<EditUser>,
) -> Result<Json<Value>, AppError> {
    validate_role(&request.role)?;
    let new_hash = if let Some(password) = request.password {
        validate_credentials("user", &password)?;
        Some(tokio::task::spawn_blocking(move || password_hash(&password))
            .await.map_err(|_| AppError::Internal("password hashing task failed".into()))??)
    } else { None };
    let mut tx = state.pool.begin().await?;
    sqlx::query("SELECT pg_advisory_xact_lock(73482910)").execute(&mut *tx).await?;
    let old: Option<(String, bool)> = sqlx::query_as("SELECT role, disabled FROM dashboard_users WHERE user_id = $1 FOR UPDATE")
        .bind(id).fetch_optional(&mut *tx).await?;
    let (old_role, old_disabled) = old.ok_or(AppError::NotFound)?;
    if old_role == "admin" && !old_disabled && (request.role != "admin" || request.disabled) {
        let (count,): (i64,) = sqlx::query_as("SELECT count(*) FROM dashboard_users WHERE role = 'admin' AND NOT disabled")
            .fetch_one(&mut *tx).await?;
        if count <= 1 { return Err(AppError::BadRequest("cannot remove the last administrator".into())); }
    }
    sqlx::query(
        "UPDATE dashboard_users SET role = $2, disabled = $3, password_hash = COALESCE($4, password_hash), \
         failed_logins = 0, locked_until = NULL WHERE user_id = $1"
    ).bind(id).bind(&request.role).bind(request.disabled).bind(new_hash).execute(&mut *tx).await?;
    sqlx::query("DELETE FROM dashboard_sessions WHERE user_id = $1")
        .bind(id).execute(&mut *tx).await?;
    tx.commit().await?;
    Ok(Json(json!({ "ok": true })))
}

pub async fn bootstrap(pool: &sqlx::PgPool, username: &str) -> anyhow::Result<()> {
    use anyhow::Context;
    let password = rpassword::prompt_password("Initial administrator password: ")?;
    let confirmation = rpassword::prompt_password("Confirm password: ")?;
    anyhow::ensure!(password == confirmation, "passwords do not match");
    validate_credentials(username, &password).map_err(|_| anyhow::anyhow!("invalid username or password"))?;
    let hash = tokio::task::spawn_blocking(move || password_hash(&password))
        .await.context("password hashing task")?
        .map_err(|_| anyhow::anyhow!("password hashing failed"))?;
    let mut tx = pool.begin().await?;
    sqlx::query("SELECT pg_advisory_xact_lock(73482910)").execute(&mut *tx).await?;
    let (count,): (i64,) = sqlx::query_as("SELECT count(*) FROM dashboard_users").fetch_one(&mut *tx).await?;
    anyhow::ensure!(count == 0, "dashboard users already exist");
    sqlx::query("INSERT INTO dashboard_users (user_id, username, password_hash, role) VALUES ($1, $2, $3, 'admin')")
        .bind(Uuid::new_v4()).bind(username).bind(hash).execute(&mut *tx).await?;
    tx.commit().await?;
    eprintln!("Initial administrator created.");
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::body::Body;
    use axum::http::{Request, StatusCode};
    use axum::routing::{get, post};
    use axum::Router;
    use tokio::sync::broadcast;
    use tower::ServiceExt;

    #[sqlx::test]
    #[ignore = "requires a PostgreSQL test database"]
    async fn sessions_enforce_roles_origins_and_external_key_scope(pool: sqlx::PgPool) {
        let password = "test-password-123";
        for role in ["viewer", "operator", "admin"] {
            sqlx::query("INSERT INTO dashboard_users (user_id, username, password_hash, role) VALUES ($1, $2, $3, $2)")
                .bind(Uuid::new_v4()).bind(role).bind(password_hash(password).unwrap())
                .execute(&pool).await.unwrap();
        }
        sqlx::query("INSERT INTO api_keys (key_hash, label) VALUES ($1, 'test')")
            .bind(hash_token("integration-key")).execute(&pool).await.unwrap();
        let (tx, _) = broadcast::channel(16);
        let state = AppState { pool: pool.clone(), tx, dashboard_origin: "https://systems-monitor.pak".into(), login_limit: std::sync::Arc::new(tokio::sync::Semaphore::new(4)), release_public_key: None };
        let app = Router::new()
            .route("/api/v1/login", post(login))
            .route("/api/v1/users", get(list))
            .route("/api/v1/stats", get(crate::routes::dashboard::stats))
            .route("/api/v1/export", get(crate::routes::export::export))
            .route("/api/v1/export/table", post(crate::routes::export::export_table))
            .route("/api/v1/systems/:id/force-refresh", post(crate::routes::dashboard::force_refresh))
            .route("/api/v1/external/systems", get(crate::routes::external::systems))
            .with_state(state);
        async fn login_cookie(app: &Router, username: &str, password: &str) -> String {
            let request = Request::post("/api/v1/login")
                .header("origin", "https://systems-monitor.pak")
                .header("content-type", "application/json")
                .body(Body::from(json!({ "username": username, "password": password }).to_string())).unwrap();
            let response = app.clone().oneshot(request).await.unwrap();
            assert_eq!(response.status(), StatusCode::OK);
            response.headers()[header::SET_COOKIE].to_str().unwrap().split(';').next().unwrap().to_owned()
        }
        let viewer = login_cookie(&app, "viewer", password).await;
        let operator = login_cookie(&app, "operator", password).await;
        let admin = login_cookie(&app, "admin", password).await;
        for (cookie, expected) in [(&viewer, StatusCode::FORBIDDEN), (&operator, StatusCode::OK), (&admin, StatusCode::OK)] {
            let request = Request::get("/api/v1/export?format=xlsx")
                .header("cookie", cookie).body(Body::empty()).unwrap();
            assert_eq!(app.clone().oneshot(request).await.unwrap().status(), expected);
            let request = Request::post("/api/v1/export/table")
                .header("cookie", cookie).header("origin", "https://systems-monitor.pak")
                .header("content-type", "application/json").body(Body::from(r#"{"rows":[]}"#)).unwrap();
            assert_eq!(app.clone().oneshot(request).await.unwrap().status(), expected);
        }
        let request = Request::post("/api/v1/export/table")
            .header("cookie", &operator).header("origin", "https://attacker.invalid")
            .header("content-type", "application/json").body(Body::from(r#"{"rows":[]}"#)).unwrap();
        assert_eq!(app.clone().oneshot(request).await.unwrap().status(), StatusCode::UNAUTHORIZED);
        for (cookie, expected) in [(&viewer, StatusCode::FORBIDDEN), (&operator, StatusCode::FORBIDDEN), (&admin, StatusCode::OK)] {
            let request = Request::get("/api/v1/users").header("cookie", cookie).body(Body::empty()).unwrap();
            assert_eq!(app.clone().oneshot(request).await.unwrap().status(), expected);
        }
        for (cookie, expected) in [(&viewer, StatusCode::FORBIDDEN), (&operator, StatusCode::NOT_FOUND)] {
            let request = Request::post(format!("/api/v1/systems/{}/force-refresh", Uuid::new_v4()))
                .header("cookie", cookie).header("origin", "https://systems-monitor.pak").body(Body::empty()).unwrap();
            assert_eq!(app.clone().oneshot(request).await.unwrap().status(), expected);
        }
        let request = Request::post(format!("/api/v1/systems/{}/force-refresh", Uuid::new_v4()))
            .header("cookie", &operator).header("origin", "https://attacker.invalid").body(Body::empty()).unwrap();
        assert_eq!(app.clone().oneshot(request).await.unwrap().status(), StatusCode::UNAUTHORIZED);
        let request = Request::get("/api/v1/stats").header("X-API-Key", "integration-key").body(Body::empty()).unwrap();
        assert_eq!(app.clone().oneshot(request).await.unwrap().status(), StatusCode::UNAUTHORIZED);
        let request = Request::get("/api/v1/external/systems").header("X-API-Key", "integration-key").body(Body::empty()).unwrap();
        assert_eq!(app.clone().oneshot(request).await.unwrap().status(), StatusCode::OK);
        sqlx::query("UPDATE dashboard_users SET disabled = true WHERE username = 'viewer'").execute(&pool).await.unwrap();
        let request = Request::get("/api/v1/stats").header("cookie", &viewer).body(Body::empty()).unwrap();
        assert_eq!(app.clone().oneshot(request).await.unwrap().status(), StatusCode::UNAUTHORIZED);
        let (admin_id,): (Uuid,) = sqlx::query_as("SELECT user_id FROM dashboard_users WHERE username = 'admin'")
            .fetch_one(&pool).await.unwrap();
        let error = edit(State(AppState { pool, tx: broadcast::channel(16).0,
            dashboard_origin: "https://systems-monitor.pak".into(),
            login_limit: std::sync::Arc::new(tokio::sync::Semaphore::new(4)), release_public_key: None }),
            ApiAuth, Path(admin_id), Json(EditUser { role: "viewer".into(), disabled: false, password: None })
        ).await;
        assert!(matches!(error, Err(AppError::BadRequest(_))));
    }
}
