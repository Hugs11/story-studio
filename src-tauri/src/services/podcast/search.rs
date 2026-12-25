use super::{apple, http_client, validate_remote_url, FEED_TIMEOUT};
use crate::support::user_message::codes::PODCAST_APPLE_SEARCH_FAILED as FAILED;
use reqwest::{blocking::Client, Url};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Podcast {
    collection_id: u64,
    collection_name: String,
    artist_name: Option<String>,
    track_count: Option<u64>,
    feed_url: Option<String>,
}

fn parse_results(bytes: &[u8]) -> Result<Vec<Podcast>, String> {
    #[derive(Deserialize)]
    struct Response {
        results: Vec<serde_json::Value>,
    }
    let response: Response =
        serde_json::from_slice(bytes).map_err(|e| apple::failure(FAILED, e))?;
    let mut ids = HashSet::new();
    // Ordre d'Apple gardé, podcasts sans flux compris : le titre exact cherché reste en tête, avec la raison.
    Ok(response
        .results
        .into_iter()
        .filter_map(|row| serde_json::from_value::<Podcast>(row).ok())
        .filter(|p| !p.collection_name.trim().is_empty() && ids.insert(p.collection_id))
        .map(|mut p| {
            p.feed_url = p.feed_url.filter(|s| validate_remote_url(s).is_ok());
            p
        })
        .collect())
}

fn fetch(client: &Client, mut url: Url, term: &str, country: &str) -> Result<Vec<Podcast>, String> {
    if country.len() != 2 || !country.bytes().all(|b| b.is_ascii_alphabetic()) {
        return Err(apple::failure(FAILED, "Invalid country code"));
    }
    url.query_pairs_mut()
        .append_pair("media", "podcast")
        .append_pair("entity", "podcast")
        .append_pair("limit", "25")
        .append_pair("country", country)
        .append_pair("term", term);
    parse_results(&apple::fetch_bytes(client, url, FAILED)?)
}

pub fn search(term: &str, country: &str) -> Result<Vec<Podcast>, String> {
    let url = Url::parse("https://itunes.apple.com/search").expect("constant Apple search URL");
    fetch(&http_client(FEED_TIMEOUT)?, url, term, country)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{
        io::{Read, Write},
        net::TcpListener,
        thread,
    };

    #[test]
    fn keeps_service_order_and_drops_unusable_feed_addresses() {
        let results = parse_results(
            br#"{"results":[
                {"collectionId":1,"collectionName":"No RSS"},
                {"collectionId":2,"collectionName":" "},
                {"collectionId":2,"collectionName":"B","feedUrl":"https://example.org/b"},
                {"collectionId":3,"collectionName":"Invalid","feedUrl":"file:///x"},
                {"collectionId":4,"collectionName":"A","feedUrl":"http://example.org/a"},
                {"collectionId":4,"collectionName":"Duplicate"},
                {"collectionId":5}
            ]}"#,
        )
        .unwrap();
        let ids: Vec<_> = results.iter().map(|p| p.collection_id).collect();
        assert_eq!(ids, [1, 2, 3, 4]);
        assert_eq!(
            results[1].feed_url.as_deref(),
            Some("https://example.org/b")
        );
        assert!(results[0].feed_url.is_none() && results[2].feed_url.is_none());
        assert!(parse_results(br#"{"results":[]}"#).unwrap().is_empty());
    }

    #[test]
    fn rejects_invalid_country_before_request() {
        let url = Url::parse("http://127.0.0.1:0").unwrap();
        for country in ["", "fra", "f1", "é"] {
            assert!(fetch(&Client::new(), url.clone(), "a", country)
                .unwrap_err()
                .contains("Invalid country"));
        }
    }

    #[test]
    fn search_http_encodes_term_and_reports_failures() {
        let client = Client::builder().no_proxy().build().unwrap();
        for (status, body) in [
            (
                "200 OK",
                r#"{"results":[{"collectionId":42,"collectionName":"Été","artistName":"Z","trackCount":12}]}"#,
            ),
            ("503 Service Unavailable", "unavailable"),
            ("200 OK", "invalid json"),
        ] {
            let listener = TcpListener::bind("127.0.0.1:0").unwrap();
            let url =
                Url::parse(&format!("http://{}/search", listener.local_addr().unwrap())).unwrap();
            let server = thread::spawn(move || {
                let (mut stream, _) = listener.accept().unwrap();
                let mut request = [0; 4096];
                let size = stream.read(&mut request).unwrap();
                assert!(String::from_utf8_lossy(&request[..size]).contains(
                    "GET /search?media=podcast&entity=podcast&limit=25&country=fr&term=%C3%89t%C3%A9+%26+mer"
                ));
                write!(
                    stream,
                    "HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                )
                .unwrap();
            });
            let result = fetch(&client, url, "Été & mer", "fr");
            server.join().unwrap();
            if body.starts_with('{') {
                let rows = result.unwrap();
                assert_eq!(rows[0].collection_name, "Été");
                assert_eq!(rows[0].artist_name.as_deref(), Some("Z"));
                assert_eq!(rows[0].track_count, Some(12));
            } else {
                assert!(result.unwrap_err().contains(FAILED));
            }
        }
    }
}
