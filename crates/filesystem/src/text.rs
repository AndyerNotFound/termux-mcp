use anyhow::{Context, Result, ensure};
use regex::RegexBuilder;
use serde_json::{Value, json};
use sha2::Digest;
use std::collections::VecDeque;
use tm_core::LIMIT;

pub fn scan(bytes: &[u8], args: &Value) -> Result<String> {
    let action = &args["action"];
    if action == "hash" {
        return Ok(match args["algorithm"].as_str().unwrap_or("md5") {
            "sha1" => format!("{:x}", sha1::Sha1::digest(bytes)),
            "sha256" => format!("{:x}", sha2::Sha256::digest(bytes)),
            _ => format!("{:x}", md5::Md5::digest(bytes)),
        });
    }
    let text = String::from_utf8_lossy(bytes);
    if action == "wc" {
        return Ok(format!(
            "Lines:{} Words:{} Bytes:{}",
            bytes.iter().filter(|c| **c == b'\n').count(),
            text.split_whitespace().count(),
            bytes.len()
        ));
    }
    let count = args["lines"].as_u64().unwrap_or(10) as usize;
    if count == 0 {
        return Ok(String::new());
    }
    let mut lines = VecDeque::<&str>::new();
    let mut size = 0;
    for s in text.lines() {
        if lines.len() == count {
            size -= lines.pop_front().unwrap().len() + 1;
        }
        size += s.len() + 1;
        ensure!(size <= LIMIT + 1, "Line limit exceeded");
        lines.push_back(s);
        if action == "head" && lines.len() == count {
            break;
        }
    }
    Ok(lines.make_contiguous().join("\n"))
}

pub fn process(text: &str, args: &Value) -> Result<(String, usize)> {
    let pat = args["searchPattern"]
        .as_str()
        .context("Missing search pattern")?;
    let regex = args["useRegex"] == true;
    let src = if regex {
        pat.into()
    } else {
        regex::escape(pat)
    };
    let re = RegexBuilder::new(&src)
        .size_limit(2 * 1024 * 1024)
        .build()
        .map_err(|_| anyhow::anyhow!("Invalid or unsupported regex"))?;
    if args["action"] == "replace" {
        ensure!(!pat.is_empty(), "Empty search pattern");
        let rep = args["replaceWith"]
            .as_str()
            .context("Missing replacement")?;
        let mut pos = 0;
        let mut n = 0;
        let mut out = String::new();
        for caps in re.captures_iter(text) {
            let m = caps.get(0).unwrap();
            n += 1;
            ensure!(n <= 10000, "Replacement limit exceeded");
            out.push_str(&text[pos..m.start()]);
            if regex {
                expand(&mut out, text, &caps, rep)?
            } else {
                out.push_str(rep)
            }
            pos = m.end();
            ensure!(out.len() <= LIMIT, "Output limit exceeded");
        }
        out.push_str(&text[pos..]);
        ensure!(out.len() <= LIMIT, "Output limit exceeded");
        return Ok((out, n));
    }
    let mut rows = vec![];
    let mut lines = vec![];
    for (i, s) in text.split('\n').enumerate() {
        if re.is_match(s) {
            ensure!(rows.len() + lines.len() < 10000, "Search limit exceeded");
            if args["action"] == "search" {
                rows.push(json!({"line":i+1,"text":s}))
            } else {
                lines.push(s)
            }
        }
    }
    Ok((
        if args["action"] == "search" {
            serde_json::to_string_pretty(&rows)?
        } else {
            let s = lines.join("\n");
            if s.is_empty() { "(none)".into() } else { s }
        },
        0,
    ))
}
// Preserve JS replacement tokens rather than interpreting literal '$' as Rust capture syntax.
fn expand(out: &mut String, text: &str, c: &regex::Captures<'_>, mut rep: &str) -> Result<()> {
    let m = c.get(0).unwrap();
    while let Some((pre, rest)) = rep.split_once('$') {
        out.push_str(pre);
        rep = rest;
        let b = rest.as_bytes();
        let mut used = 1;
        let part = match b.first() {
            Some(b'$') => "$",
            Some(b'&') => m.as_str(),
            Some(b'`') => &text[..m.start()],
            Some(b'\'') => &text[m.end()..],
            Some(b'0'..=b'9') => {
                let mut i = (b[0] - 48) as usize;
                if b.get(1).is_some_and(u8::is_ascii_digit) {
                    let j = i * 10 + (b[1] - 48) as usize;
                    if j < c.len() {
                        i = j;
                        used = 2;
                    }
                }
                if i == 0 || i >= c.len() {
                    out.push('$');
                    continue;
                }
                c.get(i).map_or("", |x| x.as_str())
            }
            Some(b'<') if rest.contains('>') => {
                used = rest.find('>').unwrap() + 1;
                c.name(&rest[1..used - 1]).map_or("", |x| x.as_str())
            }
            _ => {
                out.push('$');
                continue;
            }
        };
        ensure!(
            out.len() + part.len() <= LIMIT,
            "Replacement limit exceeded"
        );
        out.push_str(part);
        rep = &rep[used..];
    }
    out.push_str(rep);
    Ok(())
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn replace() {
        let mut a = json!({"action":"replace","searchPattern":"(a)","useRegex":true,"replaceWith":"$1$$$&"});
        assert_eq!(process("ab", &a).unwrap(), ("a$ab".into(), 1));
        a["useRegex"] = json!(false);
        assert_eq!(process("(a)", &a).unwrap().0, "$1$$$&");
    }
}
