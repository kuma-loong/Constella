mod access;
mod accounts;
mod activity;
mod admin;
mod api;
mod limits;
mod nodes;
pub(crate) mod ownership;
mod schema;
mod store;

pub use schema::migrate;
pub use store::user_by_id;

use crate::{App, Error, document};
use axum::Json;
use axum::Router;
use axum::extract::{Request, State};
use axum::http::{HeaderValue, Method, StatusCode, header};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use serde_json::json;
use std::env;
use std::path::Path;
use std::sync::Arc;

pub struct Lab {
    access: access::Access,
    pub store: store::Store,
    limits: limits::Limits,
    accounts: accounts::Policy,
    activity_readers: Arc<tokio::sync::Semaphore>,
    bootstrap: String,
    shell: Option<String>,
    origin: String,
}

#[derive(Clone)]
pub struct Session {
    pub user: store::User,
    pub request: String,
    pub expires: u64,
}

impl Lab {
    pub fn from_env() -> Result<Self, Error> {
        let mode = env::var("CONSTELLA_AUTH_MODE").unwrap_or_default();
        if mode.trim() != "cloudflare-access" {
            return Err("Lab requires CONSTELLA_AUTH_MODE=cloudflare-access".into());
        }
        fn setting(name: &str) -> Result<String, Error> {
            let value = env::var(name).unwrap_or_default().trim().to_owned();
            if value.is_empty() {
                Err(format!("{name} is required").into())
            } else {
                Ok(value)
            }
        }
        let origin = access::https_origin(&setting("CONSTELLA_PUBLIC_ORIGIN")?)?;
        let issuer = access::https_origin(&setting("CONSTELLA_ACCESS_TEAM_DOMAIN")?)?;
        let bootstrap = store::normalize_email(&setting("CONSTELLA_BOOTSTRAP_ADMIN_EMAIL")?)
            .ok_or("invalid CONSTELLA_BOOTSTRAP_ADMIN_EMAIL")?;
        let access = access::Access::new(issuer, &setting("CONSTELLA_ACCESS_AUD")?)?;
        let store = store::Store::open(Path::new(&setting("CONSTELLA_LAB_DB_PATH")?))?;
        Ok(Self {
            shell: env::var_os("CONSTELLA_FRONTEND_DIST")
                .map(|dir| std::fs::read_to_string(Path::new(&dir).join("index.html")))
                .transpose()?,
            access,
            store,
            bootstrap,
            origin,
            limits: limits::Limits::default(),
            accounts: accounts::Policy::from_env()?,
            activity_readers: Arc::new(tokio::sync::Semaphore::new(2)),
        })
    }
}

pub fn protect(router: Router, app: Arc<App>) -> Router {
    let prewarm_app = app.clone();
    tokio::spawn(async move {
        let mut shutdown = prewarm_app.shutdown.subscribe();
        let Some(lab) = prewarm_app.lab.as_ref() else {
            return;
        };
        // Pre-warm JWKS immediately on startup and refresh proactively every 30 minutes.
        loop {
            tokio::select! {
                _ = lab.access.prewarm() => {},
                _ = shutdown.wait_for(|closed| *closed) => return,
            }
            tokio::select! {
                _ = tokio::time::sleep(std::time::Duration::from_secs(1800)) => {},
                _ = shutdown.wait_for(|closed| *closed) => return,
            }
        }
    });
    let protected = router
        .merge(api::routes(app.clone()))
        .layer(middleware::from_fn_with_state(app, authenticate));
    protected
        .clone()
        .layer(axum::Extension(document::InitialApi(protected)))
}

fn reject(status: StatusCode, code: &str, request: &str) -> Response {
    let mut response = (status, Json(json!({"error":code,"request_id":request}))).into_response();
    headers(&mut response, request);
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}

fn headers(response: &mut Response, request: &str) {
    let headers = response.headers_mut();
    headers.insert(
        "x-request-id",
        HeaderValue::from_str(request).expect("valid request ID"),
    );
    headers.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    headers.insert(header::X_FRAME_OPTIONS, HeaderValue::from_static("DENY"));
    headers.insert(
        header::REFERRER_POLICY,
        HeaderValue::from_static("same-origin"),
    );
    headers.insert(
        header::CONTENT_SECURITY_POLICY,
        HeaderValue::from_static("frame-ancestors 'none'; object-src 'none'; base-uri 'self'"),
    );
}

fn get_header<'a>(headers: &'a axum::http::HeaderMap, name: &str) -> Option<&'a str> {
    headers.get(name).and_then(|value| value.to_str().ok())
}

// Trace just the history route so an interrupted fetch can be correlated without logging identity.
struct OverviewTiming {
    started: std::time::Instant,
    id: String,
    status: Option<StatusCode>,
}

impl Drop for OverviewTiming {
    fn drop(&mut self) {
        let status = self
            .status
            .map(|code| code.as_u16().to_string())
            .unwrap_or_else(|| "canceled".to_owned());
        eprintln!(
            "Lab overview request={} status={} origin_ms={}",
            self.id,
            status,
            self.started.elapsed().as_millis()
        );
    }
}

async fn authenticate(State(app): State<Arc<App>>, request: Request, next: Next) -> Response {
    if request.uri().path() != "/api/analytics/overview" {
        let timed = request.uri().path().starts_with("/api/analytics/node/")
            || get_header(request.headers(), "accept").is_some_and(|a| a.contains("text/html"));
        let started = std::time::Instant::now();
        let mut response = authenticated(app, request, next, None).await;
        if timed {
            let value = format!("origin;dur={:.1}", started.elapsed().as_secs_f64() * 1000.);
            response
                .headers_mut()
                .insert("server-timing", HeaderValue::from_str(&value).unwrap());
        }
        return response;
    }
    let mut timing = OverviewTiming {
        started: std::time::Instant::now(),
        id: uuid::Uuid::new_v4().simple().to_string(),
        status: None,
    };
    let mut response = authenticated(app, request, next, Some(timing.id.clone())).await;
    timing.status = Some(response.status());
    let metric = format!("origin;dur={}", timing.started.elapsed().as_millis());
    response
        .headers_mut()
        .insert("server-timing", HeaderValue::from_str(&metric).unwrap());
    response
}

async fn authenticated(
    app: Arc<App>,
    mut request: Request,
    next: Next,
    id: Option<String>,
) -> Response {
    let lab = app.lab.as_ref().expect("Lab is enabled");
    let path = request.uri().path();
    if matches!(
        path,
        "/api/health" | "/api/agents/ws" | "/api/highres/stream"
    ) {
        return next.run(request).await;
    }
    let id = id.unwrap_or_else(|| uuid::Uuid::new_v4().simple().to_string());
    let Some(token) = get_header(request.headers(), "cf-access-jwt-assertion")
        .filter(|token| !token.is_empty())
        .map(str::to_owned)
    else {
        return reject(StatusCode::UNAUTHORIZED, "access_identity_required", &id);
    };
    let Ok(identity) = lab.access.verify(&token).await else {
        return reject(StatusCode::UNAUTHORIZED, "invalid_access_identity", &id);
    };
    let document = *request.method() == Method::GET
        && lab.shell.is_some()
        && (matches!(
            path,
            "/" | "/overview"
                | "/jobs"
                | "/performance"
                | "/profile"
                | "/profile/settings"
                | "/account"
                | "/management"
                | "/admin"
                | "/index.html"
        ) || path.starts_with("/nodes/"))
        && get_header(request.headers(), "accept").is_some_and(|v| v.contains("text/html"));
    let expires = identity.expires;
    let (user, document_user) = if !document
        && let Some(cached) = lab.store.cached_user(&identity)
    {
        (cached, None)
    } else {
        let bootstrap = lab.bootstrap.clone();
        let audit_id = id.clone();
        let identity_for_cache = identity.clone();
        match lab
            .store
            .run(move |conn| {
                let user = store::resolve(conn, &identity, &bootstrap, &audit_id)?;
                let payload = if document && user.status == "active" {
                    Some(
                        store::user_payload(conn, &user.id)?
                            .ok_or(rusqlite::Error::QueryReturnedNoRows)?,
                    )
                } else {
                    None
                };
                Ok((user, payload))
            })
            .await
        {
            Ok((user, payload)) => {
                lab.store.cache_user(&identity_for_cache, &user);
                (user, payload)
            }
            Err(error) => {
                eprintln!("Lab identity lookup: {error}");
                return reject(
                    StatusCode::SERVICE_UNAVAILABLE,
                    "identity_store_unavailable",
                    &id,
                );
            }
        }
    };
    if user.status != "active"
        || document_user
            .as_ref()
            .is_some_and(|payload| payload["status"] != "active")
    {
        return reject(StatusCode::FORBIDDEN, "user_not_active", &id);
    }
    let method = request.method();
    if (path.starts_with("/api/lab/admin")
        || path.starts_with("/api/docs")
        || path == "/openapi.json"
        || (path == "/api/settings" && method == Method::PATCH))
        && user.role != "admin"
    {
        return reject(StatusCode::FORBIDDEN, "admin_required", &id);
    }
    if matches!(
        *method,
        Method::POST | Method::PATCH | Method::DELETE | Method::PUT
    ) && (get_header(request.headers(), "origin").map(|origin| origin.trim_end_matches('/'))
        != Some(lab.origin.as_str())
        || get_header(request.headers(), "x-constella-request") != Some("same-origin"))
    {
        return reject(StatusCode::FORBIDDEN, "csrf_check_failed", &id);
    }
    if let (Some(payload), Some(shell)) = (document_user, lab.shell.as_deref()) {
        let needs_onboarding =
            payload["onboarding_completed_at"].is_null() && payload["role"] != "viewer";
        let data = document::bootstrap(&app, path, Some(payload), needs_onboarding);
        let mut response = document::render(shell, &data, &request, &user.role, needs_onboarding);
        headers(&mut response, &id);
        response.headers_mut().insert(
            header::CACHE_CONTROL,
            HeaderValue::from_static("private, no-store"),
        );
        return response;
    }
    request.extensions_mut().insert(Session {
        user,
        request: id.clone(),
        expires,
    });
    let mut response = next.run(request).await;
    headers(&mut response, &id);
    response
}
