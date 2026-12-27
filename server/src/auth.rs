use axum::async_trait;
use axum::extract::FromRequestParts;
use axum::http::header::{AUTHORIZATION, COOKIE};
use axum::http::request::Parts;
use axum::http::Method;
use sha2::{Digest, Sha256};
use sqlx::PgPool;
use uuid::Uuid;

use crate::error::AppError;
use crate::AppState;

pub fn hash_token(token: &str) -> String {
    let mut h = Sha256::new();
    h.update(token.as_bytes());
    hex::encode(h.finalize())
}

pub fn generate_token() -> String {
    use rand::RngCore;
    let mut bytes = [0u8; 32];
    rand::thread_rng().fill_bytes(&mut bytes);
    hex::encode(bytes)
}

fn bearer(parts: &Parts) -> Option<&str> {
    parts
        .headers
        .get(AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.strip_prefix("Bearer "))
}

pub struct AgentAuth {
    pub agent_id: Uuid,
}

#[async_trait]
impl FromRequestParts<AppState> for AgentAuth {
    type Rejection = AppError;

    async fn from_request_parts(parts: &mut Parts, state: &AppState) -> Result<Self, Self::Rejection> {
        let token = bearer(parts).ok_or(AppError::Unauthorized("missing bearer token"))?;
        let h = hash_token(token);
        let row: Option<(Uuid,)> = sqlx::query_as(
            "SELECT agent_id FROM agents WHERE token_hash = $1 AND revoked_at IS NULL"
        )
        .bind(&h)
        .fetch_optional(&state.pool)
        .await?;
        let (agent_id,) = row.ok_or(AppError::Unauthorized("invalid agent token"))?;
        Ok(AgentAuth { agent_id })
    }
}

pub struct ApiAuth;

#[async_trait]
impl FromRequestParts<AppState> for ApiAuth {
    type Rejection = AppError;

    async fn from_request_parts(parts: &mut Parts, state: &AppState) -> Result<Self, Self::Rejection> {
        let session = SessionAuth::from_request_parts(parts, state).await?;
        if parts.method != Method::GET && parts.method != Method::HEAD {
            crate::users::require_origin(&parts.headers, state)?;
        }
        let required = required_role(&parts.method, parts.uri.path());
        if role_level(&session.role) < required {
            return Err(AppError::Forbidden);
        }
        Ok(ApiAuth)
    }
}

fn role_level(role: &str) -> u8 {
    match role { "viewer" => 1, "operator" => 2, "admin" => 3, _ => 0 }
}

fn required_role(method: &Method, path: &str) -> u8 {
    if *method == Method::GET {
        if ["/api/v1/systems", "/api/v1/stats", "/api/v1/stream", "/api/v1/agents"].contains(&path) {
            return 1;
        }
    }
    if (*method == Method::GET && path == "/api/v1/export") ||
       (*method == Method::POST && path == "/api/v1/export/table") {
        return 2;
    }
    if let Some(rest) = path.strip_prefix("/api/v1/systems/") {
        let mut segments = rest.split('/');
        if segments.next().and_then(|id| Uuid::parse_str(id).ok()).is_some() {
            match (method, segments.next(), segments.next()) {
                (&Method::GET, None | Some("notes"), None) => return 1,
                (&Method::POST, Some("ping" | "force-refresh" | "maintenance" | "notes"), None) => return 2,
                (&Method::DELETE, None, None) => return 2,
                _ => {}
            }
        }
    }
    3
}

pub struct SessionAuth {
    pub username: String,
    pub role: String,
    pub session_hash: String,
}

#[async_trait]
impl FromRequestParts<AppState> for SessionAuth {
    type Rejection = AppError;

    async fn from_request_parts(parts: &mut Parts, state: &AppState) -> Result<Self, Self::Rejection> {
        let cookies = parts.headers.get(COOKIE).and_then(|v| v.to_str().ok())
            .ok_or(AppError::Unauthorized("missing session"))?;
        let mut tokens = cookies.split(';').filter_map(|cookie| {
            let (name, value) = cookie.trim().split_once('=')?;
            (name == crate::users::COOKIE_NAME).then_some(value)
        });
        let token = tokens.next().ok_or(AppError::Unauthorized("missing session"))?;
        if tokens.next().is_some() || token.len() != 64 || !token.bytes().all(|c| c.is_ascii_hexdigit()) {
            return Err(AppError::Unauthorized("invalid session"));
        }
        let session_hash = hash_token(token);
        let row: Option<(String, String)> = sqlx::query_as(
            "SELECT u.username, u.role FROM dashboard_sessions s \
             JOIN dashboard_users u ON u.user_id = s.user_id \
             WHERE s.token_hash = $1 AND s.expires_at > now() AND NOT u.disabled"
        ).bind(&session_hash).fetch_optional(&state.pool).await?;
        let (username, role) = row.ok_or(AppError::Unauthorized("invalid session"))?;
        Ok(SessionAuth { username, role, session_hash })
    }
}

pub struct ExternalApiAuth;

#[async_trait]
impl FromRequestParts<AppState> for ExternalApiAuth {
    type Rejection = AppError;

    async fn from_request_parts(parts: &mut Parts, state: &AppState) -> Result<Self, Self::Rejection> {
        let key = parts
            .headers
            .get("X-API-Key")
            .and_then(|v| v.to_str().ok())
            .ok_or(AppError::Unauthorized("missing X-API-Key header"))?;
        verify_api_key(&state.pool, key).await?;
        Ok(ExternalApiAuth)
    }
}

// pub async fn verify_api_key(pool: &PgPool, key: &str) -> Result<(), AppError> {
//     let h = hash_token(key);
//     let row: Option<(String,)> = sqlx::query_as(
//         "SELECT key_hash FROM api_keys WHERE key_hash = $1 AND revoked_at IS NULL"
//     )
//     .bind(&h)
//     .fetch_optional(pool)
//     .await?;
//     row.ok_or(AppError::Unauthorized("invalid API key")).map(|_| ())
// }
pub async fn verify_api_key(pool: &PgPool, key: &str) -> Result<(), AppError> {
    let h = hash_token(key);
    let row: Option<(String,)> = sqlx::query_as(
        "UPDATE api_keys
         SET last_used = now()
         WHERE key_hash = $1 AND revoked_at IS NULL
         RETURNING key_hash"
    )
    .bind(&h)
    .fetch_optional(pool)
    .await?;
    row.ok_or(AppError::Unauthorized("invalid API key")).map(|_| ())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unknown_routes_default_to_admin() {
        let id = Uuid::new_v4();
        assert_eq!(required_role(&Method::GET, "/api/v1/stats"), 1);
        assert_eq!(required_role(&Method::GET, "/api/v1/settings"), 3);
        assert_eq!(required_role(&Method::POST, &format!("/api/v1/systems/{id}/force-refresh")), 2);
        assert_eq!(required_role(&Method::GET, &format!("/api/v1/systems/{id}/new-secret")), 3);
        assert_eq!(required_role(&Method::POST, "/api/v1/releases"), 3);
        assert_eq!(required_role(&Method::GET, "/api/v1/export"), 2);
        assert_eq!(required_role(&Method::POST, "/api/v1/export/table"), 2);
        assert!(role_level("viewer") < required_role(&Method::GET, "/api/v1/export"));
        assert!(role_level("viewer") < required_role(&Method::POST, "/api/v1/export/table"));
        assert!(role_level("operator") >= required_role(&Method::POST, "/api/v1/export/table"));
        assert!(role_level("admin") >= required_role(&Method::POST, "/api/v1/export/table"));
    }
}