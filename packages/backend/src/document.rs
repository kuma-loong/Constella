use crate::App;
use axum::{
    Router,
    body::{Body, Bytes, to_bytes},
    extract::{Request, State},
    http::{HeaderValue, header},
    middleware::Next,
    response::{Html, IntoResponse, Response},
};
use flate2::{Compression, read::GzDecoder, write::GzEncoder};
use futures_util::{StreamExt, future::join_all, stream};
use std::{
    io::{self, Read, Write},
    sync::Arc,
    time::Duration,
};
use tower::ServiceExt;

pub(crate) const MARKER: &str = "<!--constella-initial-reads-->";
const BIND_NODES: &str = "/api/lab/account-binding-nodes";
const ACTIVITY: &str = "/api/lab/me/activity?range=7d&status=all&q=";

#[derive(Clone)]
pub(crate) struct InitialApi(pub Router);

struct Page {
    module: Option<&'static str>,
    reads: Vec<String>,
}

impl Page {
    fn new(module: Option<&'static str>, reads: &[&str]) -> Self {
        Self {
            module,
            reads: reads.iter().map(|url| url.to_string()).collect(),
        }
    }

    fn for_request(req: &Request, role: &str, onboarding: bool) -> Self {
        if onboarding {
            return Self::new(None, &[BIND_NODES]);
        }
        let path = req.uri().path().trim_end_matches('/');
        match path {
            "" | "/overview" => Self::new(None, &["/api/analytics/overview?range=7d"]),
            "/jobs" if req.uri().query().is_none() => {
                Self::new(None, &["/api/highres/jobs?limit=80"])
            }
            "/performance" => Self::new(Some("performance"), &[]),
            "/management" | "/admin" if role == "admin" => Self::new(
                Some("admin"),
                &[
                    "/api/lab/admin/users",
                    "/api/lab/admin/bindings",
                    "/api/lab/admin/audit-events?limit=100",
                    "/api/lab/admin/nodes",
                ],
            ),
            "/profile/settings" | "/account" if role != "viewer" => {
                Self::new(Some("account"), &[BIND_NODES])
            }
            "/profile" | "/management" | "/admin" if role != "viewer" => {
                Self::new(Some("profile"), &[ACTIVITY])
            }
            "/profile" | "/management" | "/admin" | "/account" | "/profile/settings" => {
                Self::new(None, &["/api/analytics/overview?range=7d"])
            }
            _ => {
                let node = path.strip_prefix("/nodes/").filter(|s| {
                    !s.is_empty()
                        && s.bytes()
                            .all(|c| c.is_ascii_alphanumeric() || b"._~-".contains(&c))
                });
                Self {
                    module: None,
                    reads: node
                        .into_iter()
                        .map(|node| format!("/api/analytics/node/{node}?view=chart&range=24h"))
                        .collect(),
                }
            }
        }
    }
}

async fn initial_read(
    router: Router,
    url: String,
    token: Option<HeaderValue>,
    gzip: bool,
) -> Option<(Bytes, bool)> {
    // Reuse the protected GET handler, including its current role and ownership checks.
    let mut req = Request::builder().uri(url);
    if let Some(token) = token {
        req = req.header("cf-access-jwt-assertion", token);
    }
    let req = req
        .header(
            header::ACCEPT_ENCODING,
            if gzip { "gzip" } else { "identity" },
        )
        .body(Body::empty())
        .ok()?;
    let response = router.oneshot(req).await.ok()?;
    if !response.status().is_success()
        || !response
            .headers()
            .get(header::CONTENT_TYPE)?
            .to_str()
            .ok()?
            .starts_with("application/json")
    {
        return None;
    }
    let compressed = response
        .headers()
        .get(header::CONTENT_ENCODING)
        .is_some_and(|h| h == "gzip");
    Some((
        to_bytes(response.into_body(), 1024 * 1024).await.ok()?,
        compressed,
    ))
}

pub(crate) fn bootstrap(
    app: &App,
    path: &str,
    user: Option<serde_json::Value>,
    onboarding: bool,
) -> String {
    let mut data = serde_json::json!({"settings":crate::settings_json(*app.settings.borrow()).0});
    if let Some(user) = user {
        data["user"] = user;
    }
    if !onboarding && path.trim_end_matches('/') == "/performance" {
        data["performanceNodes"] = app.cluster.performance_nodes();
    }
    data.to_string().replace('<', "\\u003c")
}

pub(crate) fn render(
    shell: &str,
    data: &str,
    request: &Request,
    role: &str,
    onboarding: bool,
) -> Response {
    let page = Page::for_request(request, role, onboarding);
    let mut html = shell.replacen(
        "</head>",
        &format!(
            r#"<script type="application/json" id="constella-bootstrap">{data}</script></head>"#
        ),
        1,
    );
    if let Some(module) = page.module {
        html = html.replace(
            &format!(r#"<meta name="constella-module-{module}" content="#),
            r#"<link rel="modulepreload" crossorigin href="#,
        );
    }
    let Some(api) = request.extensions().get::<InitialApi>() else {
        return Html(html).into_response();
    };
    if page.reads.is_empty() {
        return Html(html).into_response();
    }
    let mut markers = String::new();
    for (index, url) in page.reads.iter().enumerate() {
        let escaped = url.replace('&', "&amp;");
        if html.contains(MARKER) {
            markers.push_str(&format!(
                r#"<meta name="constella-initial-read" content="{escaped}" data-index="{index}">"#
            ));
        } else {
            markers.push_str(&format!(
                r#"<link rel="preload" as="fetch" crossorigin href="{escaped}">"#
            ));
        }
    }
    html = html.replacen("</head>", &(markers + "</head>"), 1);
    let Some((prefix, suffix)) = html.split_once(MARKER) else {
        return Html(html).into_response();
    };
    let gzip = crate::accepts_gzip(request.headers());
    let mut encoder = gzip.then(|| GzEncoder::new(Vec::new(), Compression::default()));
    let first = if let Some(e) = encoder.as_mut() {
        e.write_all(prefix.as_bytes()).expect("in-memory gzip");
        e.flush().expect("in-memory gzip flush");
        Bytes::from(std::mem::take(e.get_mut()))
    } else {
        Bytes::copy_from_slice(prefix.as_bytes())
    };
    let suffix = suffix.to_owned();
    let router = api.0.clone();
    let token = request.headers().get("cf-access-jwt-assertion").cloned();
    let tail = async move {
        let reads = join_all(page.reads.into_iter().map(|url| {
            tokio::time::timeout(
                Duration::from_secs(2),
                initial_read(router.clone(), url, token.clone(), gzip),
            )
        }))
        .await;
        tokio::task::spawn_blocking(move || -> io::Result<Bytes> {
            let mut tail = Vec::new();
            for (index, result) in reads.into_iter().enumerate() {
                let Ok(Some((bytes, compressed))) = result else {
                    continue;
                };
                let mut decoded = Vec::new();
                let json = if compressed {
                    GzDecoder::new(bytes.as_ref()).read_to_end(&mut decoded)?;
                    &decoded[..]
                } else {
                    bytes.as_ref()
                };
                write!(
                    tail,
                    r#"<script type="application/json" id="constella-initial-read-{index}">"#
                )?;
                for &b in json {
                    if b == b'<' {
                        tail.extend_from_slice(br"\u003c")
                    } else {
                        tail.push(b)
                    }
                }
                tail.extend_from_slice(b"</script>");
            }
            tail.extend_from_slice(suffix.as_bytes());
            if let Some(mut e) = encoder {
                e.write_all(&tail)?;
                return Ok(e.finish()?.into());
            }
            Ok(tail.into())
        })
        .await
        .map_err(io::Error::other)?
    };
    let body =
        Body::from_stream(stream::iter([Ok::<_, io::Error>(first)]).chain(stream::once(tail)));
    let mut response = (
        [
            (header::CONTENT_TYPE, "text/html; charset=utf-8"),
            (header::VARY, "Accept-Encoding"),
            (header::HeaderName::from_static("x-accel-buffering"), "no"),
        ],
        body,
    )
        .into_response();
    if gzip {
        response
            .headers_mut()
            .insert(header::CONTENT_ENCODING, "gzip".parse().unwrap());
    }
    response
}

pub(crate) async fn community(
    State((app, shell, api)): State<(Arc<App>, Arc<String>, InitialApi)>,
    mut request: Request,
    next: Next,
) -> Response {
    let path = request.uri().path().trim_end_matches('/');
    if request.method() != axum::http::Method::GET
        || !(matches!(
            path,
            "" | "/overview" | "/jobs" | "/performance" | "/index.html"
        ) || path.starts_with("/nodes/"))
        || !request
            .headers()
            .get(header::ACCEPT)
            .and_then(|v| v.to_str().ok())
            .is_some_and(|v| v.contains("text/html"))
    {
        return next.run(request).await;
    }
    request.extensions_mut().insert(api);
    let data = bootstrap(&app, request.uri().path(), None, false);
    let mut response = render(&shell, &data, &request, "viewer", false);
    response.headers_mut().insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("private, no-store"),
    );
    response
}
