mod auth;
mod broadcast;
mod config;
mod db;
mod error;
mod reachability;
mod routes;
mod users;

use anyhow::Result;
use axum::routing::{get, post};
use axum::Router;
use sqlx::PgPool;
use tokio::sync::broadcast as tokio_broadcast;
use tower_http::cors::CorsLayer;
use tower_http::trace::TraceLayer;

use broadcast::SystemEvent;

#[derive(Clone)]
pub struct AppState {
    pub pool: PgPool,
    pub tx: tokio_broadcast::Sender<SystemEvent>,
    pub dashboard_origin: String,
    pub login_limit: std::sync::Arc<tokio::sync::Semaphore>,
    pub release_public_key: Option<pak_monitor_release::VerifyingKey>,
}

#[tokio::main]
async fn main() -> Result<()> {
    let cfg = config::Config::load()?;

    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| tracing_subscriber::EnvFilter::new(&cfg.log_level)),
        )
        .init();

    tracing::info!(bind = %cfg.bind, "starting pak-monitor-server");

    let pool = db::connect(&cfg.database_url).await?;
    tracing::info!("database connected");

    db::migrate(&pool).await?;
    tracing::info!("migrations applied");

    let args: Vec<String> = std::env::args().collect();
    if args.get(1).map(String::as_str) == Some("bootstrap-admin") {
        let username = args.get(2).ok_or_else(|| anyhow::anyhow!("usage: pak-monitor-server bootstrap-admin <username>"))?;
        users::bootstrap(&pool, username).await?;
        return Ok(());
    }
    let bind: std::net::SocketAddr = cfg.bind.parse()
        .map_err(|_| anyhow::anyhow!("bind must be a loopback socket address"))?;
    anyhow::ensure!(bind.ip().is_loopback(), "bind must be loopback behind the HTTPS reverse proxy");
    let origin: axum::http::Uri = cfg.dashboard_origin.parse()
        .map_err(|_| anyhow::anyhow!("dashboard_origin must be an HTTPS origin"))?;
    anyhow::ensure!(
        origin.scheme_str() == Some("https") && origin.authority().is_some() &&
        (origin.path().is_empty() || origin.path() == "/") && origin.query().is_none() &&
        !cfg.dashboard_origin.ends_with('/'),
        "dashboard_origin must be an HTTPS origin without a path"
    );
    db::seed_api_key_if_missing(&pool).await?;
    db::seed_enrollment_secret_if_missing(&pool).await?;

    let (tx, _) = tokio_broadcast::channel::<SystemEvent>(1024);
    let release_public_key = cfg.release_public_key.as_deref()
        .map(pak_monitor_release::public_key).transpose()?;
    let state = AppState {
        pool, tx,
        dashboard_origin: cfg.dashboard_origin,
        login_limit: std::sync::Arc::new(tokio::sync::Semaphore::new(4)),
        release_public_key,
    };

    tokio::spawn(reachability::monitor(state.clone()));

    let app = Router::new()
        .route("/api/v1/agent/enroll",    post(routes::agent::enroll))
        .route("/api/v1/agent/heartbeat", post(routes::agent::heartbeat))
        .route("/api/v1/agent/commands", get(routes::agent::commands))
        .route("/api/v1/agent/ingest",    post(routes::agent::ingest))
        .route("/api/v1/agent/updates/pending", get(routes::releases::pending))
        .route("/api/v1/agent/updates/:id", get(routes::releases::download))
        .route("/api/v1/agent/updates/:id/status", post(routes::releases::update_status))
        .route("/api/v1/login", post(users::login))
        .route("/api/v1/logout", post(users::logout))
        .route("/api/v1/session", get(users::current))
        .route("/api/v1/users", get(users::list).post(users::create))
        .route("/api/v1/users/:id", axum::routing::put(users::edit))
        .route("/api/v1/releases", get(routes::releases::list).post(routes::releases::publish)
            .layer(axum::extract::DefaultBodyLimit::max(64 * 1024 * 1024 + 4096)))
        .route("/api/v1/systems",         get(routes::dashboard::list))
        .route("/api/v1/systems/:id",     get(routes::dashboard::get_one).delete(routes::dashboard::remove_system))
        .route("/api/v1/systems/:id/ping", post(routes::dashboard::ping))
        .route("/api/v1/systems/:id/force-refresh", post(routes::dashboard::force_refresh))
        .route("/api/v1/systems/:id/updates", get(routes::releases::jobs).post(routes::releases::queue))
        .route("/api/v1/systems/:id/maintenance",   post(routes::dashboard::set_maintenance))
        .route("/api/v1/systems/:id/notes",
               get(routes::dashboard::list_notes).post(routes::dashboard::add_note))
        .route("/api/v1/stats",           get(routes::dashboard::stats))
        .route("/api/v1/settings",
               get(routes::dashboard::get_settings).put(routes::dashboard::put_settings))
        .route("/api/v1/stream",          get(routes::stream::sse))
        .route("/api/v1/export",          get(routes::export::export))
        .route("/api/v1/export/table",    post(routes::export::export_table)
            .layer(axum::extract::DefaultBodyLimit::max(8 * 1024 * 1024)))
        .route("/api/v1/external/systems", get(routes::external::systems))
        .route("/api/v1/api-keys",
               get(routes::dashboard::list_api_keys).post(routes::dashboard::create_api_key))
        .route("/api/v1/agents",     get(routes::dashboard::list_agents))
        .route("/api/v1/agents/:id/revoke",    post(routes::dashboard::revoke_agent))
        .route("/api/v1/agents/:id/reinstate", post(routes::dashboard::reinstate_agent))
        .route("/health",                 get(|| async { "ok" }))
        .with_state(state)
        .layer(CorsLayer::permissive())
        .layer(TraceLayer::new_for_http());

    let listener = tokio::net::TcpListener::bind(&cfg.bind).await?;
    tracing::info!("listening on {}", cfg.bind);
    axum::serve(listener, app).await?;
    Ok(())
}
