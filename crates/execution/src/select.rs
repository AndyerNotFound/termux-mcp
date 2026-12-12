use anyhow::{Context, Result, ensure};
use regex::{Regex, RegexBuilder};
use serde_json::{Value, json};
use std::collections::VecDeque;
use tm_core::{LIMIT, envelope};

fn num(v: &Value, k: &str, d: usize) -> usize {
    v[k].as_u64().map_or(d, |x| x as usize)
}
pub fn validate(a: &Value) -> Result<Option<Regex>> {
    let s = &a["result_selector"];
    match s["mode"].as_str() {
        Some("line_range") => {
            if let Some(rs) = s["ranges"].as_array() {
                ensure!(
                    s["start_line"].is_null()
                        && s["end_line"].is_null()
                        && rs.iter().all(|r| r[0].as_u64() <= r[1].as_u64()),
                    "INVALID_REQUEST"
                )
            } else {
                ensure!(
                    num(s, "start_line", usize::MAX) <= num(s, "end_line", 0),
                    "INVALID_REQUEST"
                )
            }
        }
        Some("line_match") => {
            ensure!(
                s["field"].is_string() != s["regex"].is_string(),
                "INVALID_REQUEST"
            );
            let pat = s["field"]
                .as_str()
                .map(regex::escape)
                .unwrap_or_else(|| s["regex"].as_str().unwrap().into());
            return Ok(Some(
                RegexBuilder::new(&pat)
                    .case_insensitive(s["ignore_case"] == true)
                    .size_limit(2 * 1024 * 1024)
                    .build()
                    .map_err(|_| anyhow::anyhow!("INVALID_REQUEST"))?,
            ));
        }
        _ => (),
    };
    Ok(None)
}
fn lines(s: &Value, text: &str, regex: Option<&Regex>) -> Result<Value> {
    let total = text.lines().count();
    let offset = num(s, "offset", 0);
    let limit = num(s, "limit", 10000);
    let mut count = 0;
    let mut last = 0;
    let mut rows = vec![];
    let mut size = 0;
    let mut append = |n: usize, line: &str| -> Result<()> {
        if n <= last {
            return Ok(());
        }
        last = n;
        count += 1;
        if count > offset && rows.len() < limit {
            let item = if s["show_line_numbers"] == true {
                format!("{n}: {line}")
            } else {
                line.to_owned()
            };
            size += item.len() + 1;
            ensure!(size <= LIMIT + 1, "limit");
            rows.push(item)
        }
        Ok(())
    };
    let mut before = VecDeque::new();
    let mut after = 0;
    let k = num(s, "lines", 0);
    let ranges = s["ranges"]
        .as_array()
        .map(|rs| {
            rs.iter()
                .map(|r| r[0].as_u64().unwrap() as usize..=r[1].as_u64().unwrap() as usize)
                .collect::<Vec<_>>()
        })
        .unwrap_or_else(|| vec![num(s, "start_line", 0)..=num(s, "end_line", 0)]);
    for (i, line) in text.lines().enumerate() {
        let n = i + 1;
        let yes = match s["mode"].as_str() {
            Some("head") => n <= k,
            Some("tail") => n > total.saturating_sub(k),
            Some("line_range") => ranges.iter().any(|r| r.contains(&n)),
            _ => {
                if regex.context("missing regex")?.is_match(line) {
                    for &(j, row) in &before {
                        append(j, row)?
                    }
                    after = n + num(s, "context_after", 0)
                }
                before.push_back((n, line));
                if before.len() > num(s, "context_before", 0) {
                    before.pop_front();
                }
                n <= after
            }
        };
        if yes {
            append(n, line)?
        }
    }
    let mut v = json!({"text":rows.join("\n"),"total_lines":total,"returned_lines":rows.len(),"truncated":count>rows.len()});
    if offset + rows.len() < count {
        v["next_offset"] = json!(offset + rows.len());
    }
    Ok(v)
}
fn selection(s: &Value, out: &str, err: &str, report: &Value, re: Option<&Regex>) -> Result<Value> {
    let stream = s["stream"].as_str();
    if s["mode"] == "json_pointer" {
        let raw: Value;
        let root = if stream.is_none() && !report.is_null() {
            report
        } else {
            raw = serde_json::from_str(if stream == Some("stderr") { err } else { out })?;
            &raw
        };
        let v = root
            .pointer(s["pointer"].as_str().context("pointer")?)
            .context("missing")?;
        let text = v.to_string();
        ensure!(text.len() <= LIMIT, "limit");
        return Ok(json!({"text":text,"value":v}));
    }
    match stream {
        Some("stdout") => lines(s, out, re),
        Some("stderr") => lines(s, err, re),
        _ => {
            let sep = if !out.is_empty() && !err.is_empty() && !out.ends_with('\n') {
                "\n"
            } else {
                ""
            };
            lines(s, &format!("{out}{sep}{err}"), re)
        }
    }
}
pub fn render(mut v: Value, s: &Value, re: Option<&Regex>) -> Value {
    let out = v["stdout"].take();
    let err = v["stderr"].take();
    let report = v["report"].take();
    for k in ["stdout", "stderr", "report"] {
        v.as_object_mut().unwrap().remove(k);
    }
    let stdout = out.as_str().unwrap_or("");
    let stderr = err.as_str().unwrap_or("");
    let running = v["status"] == "running";
    if !running && v["code"] != 0 && v["error_code"].is_null() {
        v["error_code"] = json!("COMMAND_FAILED");
    }
    let failed = v["error_code"].is_string();
    let code = v["code"].as_i64().map_or("none".into(), |c| c.to_string());
    if s.is_null() {
        let mut text = vec![];
        if !stdout.is_empty() {
            text.push(stdout.into())
        }
        if !stderr.is_empty() {
            text.push(format!("[stderr]\n{stderr}"))
        }
        if failed {
            text.push(format!(
                "{}; Exit code: {code}",
                v["error_code"].as_str().unwrap()
            ))
        }
        if text.is_empty() {
            text.push(if running { "(running)" } else { "(ok)" }.into())
        }
        if let Value::Object(m) = report {
            v.as_object_mut().unwrap().extend(m)
        } else {
            v["stdout"] = out;
            v["stderr"] = err;
        }
        return envelope(text.join("\n"), failed, v);
    }
    match selection(s, stdout, stderr, &report, re) {
        Ok(sel) => {
            let mut text = if sel["returned_lines"] == 0 {
                "(no matching output)".into()
            } else {
                sel["text"].as_str().unwrap().to_owned()
            };
            if failed {
                text.push_str(&format!(
                    "\n{} (exit: {code})",
                    v["error_code"].as_str().unwrap()
                ))
            }
            v["selection"] = sel;
            envelope(text, failed, v)
        }
        Err(_) => {
            v["selection_error"] = json!(true);
            if !failed {
                v["error_code"] = json!("RESULT_SELECTION_FAILED")
            }
            envelope("RESULT_SELECTION_FAILED: command was not retried.", true, v)
        }
    }
}
#[test]
fn ranges() {
    let v = lines(
        &json!({"mode":"line_range","ranges":[[2,3],[1,2]],"limit":2}),
        "a\nb\nc\n",
        None,
    )
    .unwrap();
    assert_eq!(v["text"], "a\nb");
    assert_eq!(v["next_offset"], 2);
    assert!(validate(&json!({"result_selector":{"mode":"line_range"}})).is_err())
}
