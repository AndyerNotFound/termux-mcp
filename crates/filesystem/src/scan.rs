//! Cap bytes actually consumed, even if the file grows after the initial stat.
use anyhow::{Result, ensure};
use serde_json::Value;
use sha2::Digest;
use std::{
    collections::VecDeque,
    fs::File,
    io::{BufRead, BufReader, Read},
};
use tm_core::LIMIT;
const MAX: u64 = 64 * 1024 * 1024;
fn hash<D: Digest>(mut reader: impl Read) -> Result<String> {
    let mut digest = D::new();
    let mut block = [0; 32768];
    let mut bytes = 0;
    loop {
        let n = reader.read(&mut block)?;
        if n == 0 {
            break;
        }
        bytes += n as u64;
        ensure!(bytes <= MAX, "File exceeds scan limit");
        digest.update(&block[..n]);
    }
    Ok(digest
        .finalize()
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect())
}
fn wc(mut reader: impl Read) -> Result<String> {
    let mut bytes = 0;
    let mut words = 0;
    let mut lines = 0;
    let mut inside = false;
    let mut block = [0; 32768];
    let mut carry = 0;
    loop {
        let n = reader.read(&mut block[carry..])?;
        bytes += n as u64;
        ensure!(bytes <= MAX, "File exceeds scan limit");
        let raw = &block[..carry + n];
        let end = if n > 0 {
            let tail = raw.len().saturating_sub(4);
            let mut idx = raw.len();
            while idx > tail && raw[idx - 1] & 0xc0 == 0x80 {
                idx -= 1
            }
            if idx > 0 {
                let width = match raw[idx - 1] {
                    0xc2..=0xdf => 2,
                    0xe0..=0xef => 3,
                    0xf0..=0xf4 => 4,
                    _ => 1,
                };
                if raw.len() - (idx - 1) < width {
                    idx - 1
                } else {
                    raw.len()
                }
            } else {
                raw.len()
            }
        } else {
            raw.len()
        };
        for c in String::from_utf8_lossy(&raw[..end]).chars() {
            if c == '\n' {
                lines += 1
            }
            let word = !(c.is_whitespace() || c == '\u{feff}');
            if word && !inside {
                words += 1
            }
            inside = word;
        }
        if n == 0 {
            break;
        }
        let len = raw.len();
        carry = len - end;
        block.copy_within(end..len, 0);
    }
    Ok(format!("Lines:{lines} Words:{words} Bytes:{bytes}"))
}
fn lines(mut r: impl BufRead, count: usize, head: bool) -> Result<String> {
    if count == 0 {
        return Ok(String::new());
    }
    let mut rows = VecDeque::<String>::new();
    let mut size = 0;
    let mut bytes = 0;
    let mut current = vec![];
    loop {
        let chunk = r.fill_buf()?;
        let end = chunk.is_empty();
        if end && current.is_empty() {
            break;
        }
        let n = chunk
            .iter()
            .position(|&b| b == b'\n')
            .map_or(chunk.len(), |i| i + 1);
        bytes += n as u64;
        ensure!(bytes <= MAX, "File exceeds scan limit");
        ensure!(current.len() + n <= LIMIT + 2, "Line too long");
        current.extend_from_slice(&chunk[..n]);
        r.consume(n);
        if !end && current.last() != Some(&b'\n') {
            continue;
        }
        if current.last() == Some(&b'\n') {
            current.pop();
        }
        if current.last() == Some(&b'\r') {
            current.pop();
        }
        let s = String::from_utf8_lossy(&current).into_owned();
        current.clear();
        if rows.len() == count {
            size -= rows.pop_front().unwrap().len() + 1
        }
        size += s.len() + 1;
        ensure!(size <= LIMIT + 1, "Output limit exceeded");
        rows.push_back(s);
        if end || (head && rows.len() == count) {
            break;
        }
    }
    Ok(rows.make_contiguous().join("\n"))
}
pub fn scan(f: File, a: &Value) -> Result<String> {
    ensure!(f.metadata()?.len() <= MAX, "File exceeds scan limit");
    let r = f.take(MAX + 1);
    match a["action"].as_str() {
        Some("hash") => match a["algorithm"].as_str() {
            Some("sha1") => hash::<sha1::Sha1>(r),
            Some("sha256") => hash::<sha2::Sha256>(r),
            _ => hash::<md5::Md5>(r),
        },
        Some("wc") => wc(r),
        _ => lines(
            BufReader::new(r),
            a["lines"].as_u64().unwrap_or(10) as usize,
            a["action"] == "head",
        ),
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn multibyte() {
        let s = format!("{}\u{3000}猫\n", "a".repeat(32767));
        assert_eq!(
            wc(s.as_bytes()).unwrap(),
            format!("Lines:1 Words:2 Bytes:{}", s.len())
        );
    }
    #[test]
    fn window() {
        let data = "a\r\nb\nlast".as_bytes();
        assert_eq!(
            lines(BufReader::with_capacity(1, data), 2, true).unwrap(),
            "a\nb"
        );
        assert_eq!(lines(data, 2, false).unwrap(), "b\nlast");
        assert_eq!(
            hash::<md5::Md5>(b"abc".as_slice()).unwrap(),
            "900150983cd24fb0d6963f7d28e17f72"
        );
    }
}
