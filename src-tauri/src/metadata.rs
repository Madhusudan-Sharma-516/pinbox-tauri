use regex::Regex;
use serde::Serialize;
use std::sync::OnceLock;
use std::time::Duration;

pub const BROWSER_UA: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CategoryInfo {
    pub category_id: String,
    pub category_label: String,
    pub sub_type: Option<String>,
    pub domain: String,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LinkMetadataResult {
    pub url: String,
    pub category_id: String,
    pub category_label: String,
    pub sub_type: Option<String>,
    pub domain: String,
    pub title: String,
    pub description: String,
    pub image_url: String,
}

struct CategoryRule {
    id: &'static str,
    label: &'static str,
    domains: &'static [&'static str],
}

const CATEGORY_RULES: &[CategoryRule] = &[
    CategoryRule {
        id: "youtube",
        label: "YouTube",
        domains: &["youtube.com", "youtu.be", "music.youtube.com", "youtube-nocookie.com"],
    },
    CategoryRule {
        id: "instagram",
        label: "Instagram",
        domains: &["instagram.com", "instagr.am"],
    },
    CategoryRule {
        id: "twitter",
        label: "X / Twitter",
        domains: &["x.com", "twitter.com", "t.co", "mobile.twitter.com"],
    },
    CategoryRule {
        id: "tiktok",
        label: "TikTok",
        domains: &["tiktok.com", "vm.tiktok.com", "vt.tiktok.com"],
    },
    CategoryRule {
        id: "reddit",
        label: "Reddit",
        domains: &["reddit.com", "redd.it", "old.reddit.com"],
    },
    CategoryRule {
        id: "github",
        label: "GitHub",
        domains: &["github.com", "gist.github.com", "github.io"],
    },
    CategoryRule {
        id: "linkedin",
        label: "LinkedIn",
        domains: &["linkedin.com", "lnkd.in"],
    },
    CategoryRule {
        id: "pinterest",
        label: "Pinterest",
        domains: &["pinterest.com", "pin.it", "pinterest.co.uk", "pinterest.in"],
    },
    CategoryRule {
        id: "spotify",
        label: "Spotify",
        domains: &["open.spotify.com", "spotify.com", "spotify.link"],
    },
    CategoryRule {
        id: "facebook",
        label: "Facebook",
        domains: &["facebook.com", "fb.com", "fb.watch", "m.facebook.com"],
    },
    CategoryRule {
        id: "twitch",
        label: "Twitch",
        domains: &["twitch.tv", "clips.twitch.tv"],
    },
    CategoryRule {
        id: "discord",
        label: "Discord",
        domains: &["discord.com", "discord.gg"],
    },
    CategoryRule {
        id: "article",
        label: "Article & Blog",
        domains: &[
            "medium.com",
            "substack.com",
            "dev.to",
            "hashnode.dev",
            "news.ycombinator.com",
            "wikipedia.org",
            "notion.so",
            "notion.site",
        ],
    },
    CategoryRule {
        id: "design",
        label: "Design",
        domains: &["figma.com", "dribbble.com", "behance.net", "canva.com", "codepen.io"],
    },
    CategoryRule {
        id: "shopping",
        label: "Shopping",
        domains: &[
            "amazon.com",
            "amazon.in",
            "amazon.co.uk",
            "amzn.to",
            "ebay.com",
            "etsy.com",
            "flipkart.com",
            "aliexpress.com",
        ],
    },
];

const COMMON_TLDS: &[&str] = &[
    "com", "org", "net", "io", "dev", "app", "co", "tv", "gg", "be", "me", "in", "uk", "ai", "ly", "it", "so", "to",
    "edu", "gov",
];

fn clean_trailing_punctuation(url: &str) -> String {
    url.trim_end_matches(|c| matches!(c, ')' | ',' | '.' | ';' | '!' | '?'))
        .to_string()
}

pub fn extract_url_from_text(text: &str) -> Option<String> {
    let trimmed = text.trim();
    if trimmed.is_empty() || trimmed.len() > 2048 {
        return None;
    }

    static EXPLICIT_RE: OnceLock<Regex> = OnceLock::new();
    let explicit_re = EXPLICIT_RE.get_or_init(|| Regex::new(r#"(?i)https?://[^\s<>"'`]+"#).unwrap());
    if let Some(m) = explicit_re.find(trimmed) {
        let cleaned = clean_trailing_punctuation(m.as_str());
        return normalize_url(&cleaned);
    }

    static BARE_RE: OnceLock<Regex> = OnceLock::new();
    let bare_re = BARE_RE.get_or_init(|| Regex::new(r"(?i)^[a-z0-9-]+(\.[a-z0-9-]+)+(/[^\s]*)?$").unwrap());
    if !trimmed.chars().any(char::is_whitespace) && bare_re.is_match(trimmed) {
        let candidate = clean_trailing_punctuation(trimmed);
        let host_part = candidate.split('/').next().unwrap_or("");
        if let Some(tld) = host_part.split('.').last() {
            let tld_lower = tld.to_ascii_lowercase();
            if COMMON_TLDS.contains(&tld_lower.as_str()) {
                return normalize_url(&format!("https://{candidate}"));
            }
        }
    }

    None
}

pub fn normalize_url(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let candidate = if trimmed.to_ascii_lowercase().starts_with("http://")
        || trimmed.to_ascii_lowercase().starts_with("https://")
    {
        trimmed.to_string()
    } else {
        format!("https://{trimmed}")
    };

    let parsed = reqwest::Url::parse(&candidate).ok()?;
    if parsed.scheme() != "http" && parsed.scheme() != "https" {
        return None;
    }
    let host = parsed.host_str()?;
    if !host.contains('.') {
        return None;
    }
    Some(parsed.to_string())
}

fn match_domain(host: &str, pattern: &str) -> bool {
    host == pattern || host.ends_with(&format!(".{pattern}"))
}

pub fn categorize_url(url: &str) -> CategoryInfo {
    let Some(normalized) = normalize_url(url) else {
        return CategoryInfo {
            category_id: "web".to_string(),
            category_label: "Web Link".to_string(),
            sub_type: None,
            domain: String::new(),
        };
    };

    let Ok(parsed) = reqwest::Url::parse(&normalized) else {
        return CategoryInfo {
            category_id: "web".to_string(),
            category_label: "Web Link".to_string(),
            sub_type: None,
            domain: String::new(),
        };
    };

    let host_raw = parsed.host_str().unwrap_or("");
    let host = host_raw
        .strip_prefix("www.")
        .or_else(|| host_raw.strip_prefix("WWW."))
        .unwrap_or(host_raw)
        .to_ascii_lowercase();
    let path = parsed.path().to_ascii_lowercase();

    for rule in CATEGORY_RULES {
        if rule.domains.iter().any(|d| match_domain(&host, d)) {
            let sub_type = match rule.id {
                "youtube" => {
                    if path.starts_with("/shorts/") {
                        Some("Short")
                    } else if path.starts_with("/playlist") {
                        Some("Playlist")
                    } else if path.starts_with("/@") || path.starts_with("/channel/") || path.starts_with("/c/") {
                        Some("Channel")
                    } else if parsed.query_pairs().any(|(k, _)| k == "v") || host == "youtu.be" {
                        Some("Video")
                    } else {
                        None
                    }
                }
                "instagram" => {
                    if path.starts_with("/reel/") || path.starts_with("/reels/") {
                        Some("Reel")
                    } else if path.starts_with("/p/") {
                        Some("Post")
                    } else if path.starts_with("/stories/") {
                        Some("Story")
                    } else if !path.is_empty() && path != "/" {
                        Some("Profile")
                    } else {
                        None
                    }
                }
                "twitter" => {
                    if path.contains("/status/") {
                        Some("Post")
                    } else {
                        None
                    }
                }
                "github" => {
                    let parts: Vec<&str> = path.split('/').filter(|s| !s.is_empty()).collect();
                    if parts.len() >= 2 {
                        Some("Repo")
                    } else if parts.len() == 1 {
                        Some("Profile")
                    } else {
                        None
                    }
                }
                "reddit" => {
                    if path.contains("/comments/") {
                        Some("Thread")
                    } else if path.starts_with("/r/") {
                        Some("Subreddit")
                    } else {
                        None
                    }
                }
                _ => None,
            };

            return CategoryInfo {
                category_id: rule.id.to_string(),
                category_label: rule.label.to_string(),
                sub_type: sub_type.map(ToString::to_string),
                domain: host,
            };
        }
    }

    if host.starts_with("docs.") || path.contains("/blog/") || path.contains("/article/") {
        return CategoryInfo {
            category_id: "article".to_string(),
            category_label: "Article & Blog".to_string(),
            sub_type: None,
            domain: host,
        };
    }

    CategoryInfo {
        category_id: "web".to_string(),
        category_label: "Web Link".to_string(),
        sub_type: None,
        domain: host,
    }
}

pub fn extract_youtube_id(url: &str) -> Option<String> {
    let parsed = reqwest::Url::parse(url).ok()?;
    let host_raw = parsed.host_str()?;
    let host = host_raw.strip_prefix("www.").unwrap_or(host_raw).to_ascii_lowercase();

    if host == "youtu.be" {
        return parsed.path().split('/').find(|s| !s.is_empty()).map(ToString::to_string);
    }
    if host.contains("youtube.com") || host.contains("youtube-nocookie.com") {
        if let Some((_, v)) = parsed.query_pairs().find(|(k, _)| k == "v") {
            if !v.is_empty() {
                return Some(v.into_owned());
            }
        }
        let parts: Vec<&str> = parsed.path().split('/').filter(|s| !s.is_empty()).collect();
        if parts.len() >= 2 && matches!(parts[0], "shorts" | "embed" | "live" | "v") {
            return Some(parts[1].to_string());
        }
    }
    None
}

pub async fn fetch_url_text_impl(
    url: &str,
    user_agent: Option<&str>,
    max_time_secs: u64,
) -> Result<String, String> {
    let parsed = reqwest::Url::parse(url.trim()).map_err(|_| "Invalid URL".to_string())?;
    if parsed.scheme() != "http" && parsed.scheme() != "https" {
        return Err("Only http and https URLs are supported".to_string());
    }

    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(max_time_secs.clamp(2, 30)))
        .user_agent(user_agent.unwrap_or(BROWSER_UA))
        .build()
        .map_err(|e| format!("HTTP client error: {e}"))?;

    let resp = client
        .get(parsed)
        .header(
            reqwest::header::ACCEPT,
            "text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8",
        )
        .header(reqwest::header::ACCEPT_LANGUAGE, "en-US,en;q=0.9")
        .send()
        .await
        .map_err(|e| format!("Request failed: {e}"))?;

    resp.text().await.map_err(|e| format!("Failed reading body: {e}"))
}

fn decode_html_entities(input: &str) -> String {
    let mut out = input
        .replace("&amp;", "&")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&#39;", "'")
        .replace("&#x27;", "'")
        .replace("&apos;", "'")
        .replace("&nbsp;", " ");

    static DEC_RE: OnceLock<Regex> = OnceLock::new();
    let dec_re = DEC_RE.get_or_init(|| Regex::new(r"&#(\d+);").unwrap());
    out = dec_re
        .replace_all(&out, |caps: &regex::Captures| {
            caps[1]
                .parse::<u32>()
                .ok()
                .and_then(char::from_u32)
                .map(|c| c.to_string())
                .unwrap_or_else(|| caps[0].to_string())
        })
        .into_owned();

    static HEX_RE: OnceLock<Regex> = OnceLock::new();
    let hex_re = HEX_RE.get_or_init(|| Regex::new(r"(?i)&#x([0-9a-f]+);").unwrap());
    out = hex_re
        .replace_all(&out, |caps: &regex::Captures| {
            u32::from_str_radix(&caps[1], 16)
                .ok()
                .and_then(char::from_u32)
                .map(|c| c.to_string())
                .unwrap_or_else(|| caps[0].to_string())
        })
        .into_owned();

    out
}

fn extract_attr(tag: &str, attr_name: &str) -> Option<String> {
    let pattern = format!(r#"(?is)\b{attr_name}\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))"#);
    let re = Regex::new(&pattern).ok()?;
    let caps = re.captures(tag)?;
    let val = caps
        .get(1)
        .or_else(|| caps.get(2))
        .or_else(|| caps.get(3))?
        .as_str()
        .trim();
    if val.is_empty() {
        None
    } else {
        Some(decode_html_entities(val))
    }
}

fn parse_open_graph(html: &str, base_url: &str) -> (String, String, String) {
    if html.is_empty() {
        return (String::new(), String::new(), String::new());
    }

    static META_RE: OnceLock<Regex> = OnceLock::new();
    let meta_re = META_RE.get_or_init(|| Regex::new(r"(?is)<(?:meta|link)\b[^>]*>").unwrap());

    let mut og_title = String::new();
    let mut tw_title = String::new();
    let mut meta_title = String::new();
    let mut og_desc = String::new();
    let mut tw_desc = String::new();
    let mut meta_desc = String::new();
    let mut og_img_sec = String::new();
    let mut og_img = String::new();
    let mut tw_img_src = String::new();
    let mut tw_img = String::new();
    let mut link_img = String::new();

    for m in meta_re.find_iter(html) {
        let tag = m.as_str();
        let prop = extract_attr(tag, "property").unwrap_or_default().to_ascii_lowercase();
        let name = extract_attr(tag, "name").unwrap_or_default().to_ascii_lowercase();
        let rel = extract_attr(tag, "rel").unwrap_or_default().to_ascii_lowercase();
        let content = extract_attr(tag, "content").or_else(|| extract_attr(tag, "href"));

        let Some(val) = content else { continue };
        match prop.as_str() {
            "og:title" if og_title.is_empty() => og_title = val,
            "og:description" if og_desc.is_empty() => og_desc = val,
            "og:image:secure_url" if og_img_sec.is_empty() => og_img_sec = val,
            "og:image" if og_img.is_empty() => og_img = val,
            _ => match name.as_str() {
                "twitter:title" if tw_title.is_empty() => tw_title = val,
                "title" if meta_title.is_empty() => meta_title = val,
                "twitter:description" if tw_desc.is_empty() => tw_desc = val,
                "description" if meta_desc.is_empty() => meta_desc = val,
                "twitter:image:src" if tw_img_src.is_empty() => tw_img_src = val,
                "twitter:image" if tw_img.is_empty() => tw_img = val,
                _ if rel == "image_src" && link_img.is_empty() => link_img = val,
                _ => {}
            },
        }
    }

    let mut title = if !og_title.is_empty() {
        og_title
    } else if !tw_title.is_empty() {
        tw_title
    } else {
        meta_title
    };

    if title.is_empty() {
        static TITLE_RE: OnceLock<Regex> = OnceLock::new();
        let title_re = TITLE_RE.get_or_init(|| Regex::new(r"(?is)<title\b[^>]*>(.*?)</title>").unwrap());
        if let Some(caps) = title_re.captures(html) {
            title = decode_html_entities(caps[1].trim());
        }
    }

    let description = if !og_desc.is_empty() {
        og_desc
    } else if !tw_desc.is_empty() {
        tw_desc
    } else {
        meta_desc
    };

    let raw_image = [og_img_sec, og_img, tw_img_src, tw_img, link_img]
        .into_iter()
        .find(|s| !s.is_empty())
        .unwrap_or_default();

    let image_url = if raw_image.is_empty() {
        String::new()
    } else if let Ok(base) = reqwest::Url::parse(base_url) {
        base.join(&raw_image).map(|u| u.to_string()).unwrap_or_default()
    } else {
        String::new()
    };

    (title, description, image_url)
}

fn build_fallback_title(url: &str, cat: &CategoryInfo) -> String {
    if let Ok(u) = reqwest::Url::parse(url) {
        let parts: Vec<&str> = u.path().split('/').filter(|s| !s.is_empty()).collect();
        if cat.category_id == "instagram" {
            return match cat.sub_type.as_deref() {
                Some("Reel") => "Instagram Reel".to_string(),
                Some("Post") => "Instagram Post".to_string(),
                _ => parts
                    .first()
                    .map(|p| format!("@{p} on Instagram"))
                    .unwrap_or_else(|| "Instagram".to_string()),
            };
        }
        if cat.category_id == "github" && parts.len() >= 2 {
            return format!("{}/{} — GitHub", parts[0], parts[1]);
        }
        if cat.category_id == "youtube" {
            return cat
                .sub_type
                .as_ref()
                .map(|s| format!("YouTube {s}"))
                .unwrap_or_else(|| "YouTube".to_string());
        }
        if let Some(last) = parts.last() {
            let clean = last
                .split('.')
                .next()
                .unwrap_or(last)
                .replace(['-', '_'], " ");
            let trimmed = clean.trim();
            if trimmed.len() > 2 {
                let short: String = trimmed.chars().take(64).collect();
                return format!("{short} · {}", cat.domain);
            }
        }
        if !cat.domain.is_empty() {
            return cat.domain.clone();
        }
    }
    url.to_string()
}

fn collapse_whitespace(s: &str) -> String {
    s.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn percent_encode(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for b in input.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

pub async fn fetch_link_metadata_impl(raw_url: &str) -> Result<LinkMetadataResult, String> {
    let url = normalize_url(raw_url).ok_or_else(|| "Please enter a valid http/https URL.".to_string())?;
    let cat = categorize_url(&url);

    let mut title = String::new();
    let mut description = String::new();
    let mut image_url = String::new();

    // 1. YouTube specialized fast extractor
    if cat.category_id == "youtube" {
        if let Some(video_id) = extract_youtube_id(&url) {
            image_url = format!("https://i.ytimg.com/vi/{video_id}/mqdefault.jpg");
        }
        let oembed_url = format!(
            "https://www.youtube.com/oembed?url={}&format=json",
            percent_encode(&url)
        );
        if let Ok(raw) = fetch_url_text_impl(&oembed_url, None, 7).await {
            if let Ok(data) = serde_json::from_str::<serde_json::Value>(&raw) {
                if let Some(t) = data.get("title").and_then(|v| v.as_str()) {
                    if !t.is_empty() {
                        title = t.to_string();
                    }
                }
                if let Some(author) = data.get("author_name").and_then(|v| v.as_str()) {
                    if !author.is_empty() {
                        description = format!("Channel: {author}");
                    }
                }
                if image_url.is_empty() {
                    if let Some(thumb) = data.get("thumbnail_url").and_then(|v| v.as_str()) {
                        image_url = thumb.to_string();
                    }
                }
            }
        }
    }

    // 2. X / Twitter specialized extractor (fxtwitter)
    if cat.category_id == "twitter" && title.is_empty() {
        if let Ok(parsed) = reqwest::Url::parse(&url) {
            let api_url = format!("https://api.fxtwitter.com{}", parsed.path());
            if let Ok(raw) = fetch_url_text_impl(&api_url, None, 7).await {
                if let Ok(data) = serde_json::from_str::<serde_json::Value>(&raw) {
                    if let Some(tweet) = data.get("tweet") {
                        let author_name = tweet.pointer("/author/name").and_then(|v| v.as_str());
                        let screen_name = tweet.pointer("/author/screen_name").and_then(|v| v.as_str());
                        title = match (author_name, screen_name) {
                            (Some(n), Some(s)) if !n.is_empty() => format!("{n} (@{s})"),
                            _ => "X Post".to_string(),
                        };
                        description = tweet
                            .get("text")
                            .and_then(|v| v.as_str())
                            .unwrap_or_default()
                            .to_string();
                        image_url = tweet
                            .pointer("/media/photos/0/url")
                            .or_else(|| tweet.pointer("/media/videos/0/thumbnail_url"))
                            .or_else(|| tweet.pointer("/author/avatar_url"))
                            .and_then(|v| v.as_str())
                            .unwrap_or_default()
                            .to_string();
                    }
                }
            }
        }
    }

    // 3. Direct HTML OpenGraph scrape
    if title.is_empty() || image_url.is_empty() {
        let ua = if cat.category_id == "instagram" {
            "facebookexternalhit/1.1"
        } else {
            BROWSER_UA
        };
        if let Ok(html) = fetch_url_text_impl(&url, Some(ua), 9).await {
            let (og_title, og_desc, og_img) = parse_open_graph(&html, &url);
            let is_login = og_title.trim().to_ascii_lowercase().starts_with("login");
            if title.is_empty() && !og_title.is_empty() && !is_login {
                title = og_title;
            }
            if description.is_empty() && !og_desc.is_empty() {
                description = og_desc;
            }
            if image_url.is_empty() && !og_img.is_empty() {
                image_url = og_img;
            }
        }
    }

    // 4. Microlink fallback
    if image_url.is_empty() || title.is_empty() {
        let endpoint = format!("https://api.microlink.io?url={}", percent_encode(&url));
        if let Ok(raw) = fetch_url_text_impl(&endpoint, None, 8).await {
            if let Ok(json) = serde_json::from_str::<serde_json::Value>(&raw) {
                if json.get("status").and_then(|v| v.as_str()) == Some("success") {
                    if let Some(data) = json.get("data") {
                        if title.is_empty() {
                            if let Some(t) = data.get("title").and_then(|v| v.as_str()) {
                                if !t.trim().to_ascii_lowercase().starts_with("login") && !t.is_empty() {
                                    title = t.to_string();
                                }
                            }
                        }
                        if description.is_empty() {
                            if let Some(d) = data.get("description").and_then(|v| v.as_str()) {
                                description = d.to_string();
                            }
                        }
                        if image_url.is_empty() {
                            image_url = data
                                .pointer("/image/url")
                                .or_else(|| data.pointer("/logo/url"))
                                .and_then(|v| v.as_str())
                                .unwrap_or_default()
                                .to_string();
                        }
                    }
                }
            }
        }
    }

    if title.is_empty() {
        title = build_fallback_title(&url, &cat);
    }

    Ok(LinkMetadataResult {
        url,
        category_id: cat.category_id,
        category_label: cat.category_label,
        sub_type: cat.sub_type,
        domain: cat.domain,
        title: collapse_whitespace(&title),
        description: collapse_whitespace(&description),
        image_url,
    })
}
