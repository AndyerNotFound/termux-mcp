use crate::process::{Work, check, executable, run};
use anyhow::{Context, Result, bail, ensure};
use serde_json::{Value, json};
use std::{fs, io::Write, path::Path};
fn detect(cwd: &Path, paths: &[&str]) -> Result<&'static str> {
    let has = |s: &str| cwd.join(s).is_file();
    if paths.iter().any(|p| p.ends_with(".py")) {
        return Ok(if has("pytest.ini") {
            "pytest"
        } else {
            "unittest"
        });
    }
    if has("package.json") {
        for name in ["vitest", "jest", "mocha"] {
            if has(&format!("node_modules/.bin/{name}")) {
                return Ok(name);
            }
        }
        return Ok("node");
    }
    for (file, runner) in [
        ("pytest.ini", "pytest"),
        ("conftest.py", "pytest"),
        ("pyproject.toml", "unittest"),
        ("setup.py", "unittest"),
        ("Makefile", "make"),
        ("makefile", "make"),
        ("GNUmakefile", "make"),
    ] {
        if has(file) {
            return Ok(runner);
        }
    }
    for entry in fs::read_dir(cwd)?.take(10000) {
        let n = entry?.file_name().to_string_lossy().into_owned();
        if n.starts_with("test") && n.ends_with(".py") {
            return Ok("unittest");
        }
        if [".test.js", ".test.mjs", ".test.cjs"]
            .iter()
            .any(|s| n.ends_with(s))
        {
            return Ok("node");
        }
    }
    if paths.iter().any(|s| s.ends_with("js")) {
        return Ok("node");
    }
    bail!("RUNNER_NOT_DETECTED")
}
pub async fn execute(w: &Work, a: &Value, rules: &[String]) -> Result<Value> {
    let paths = a["paths"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .collect::<Vec<_>>();
    ensure!(
        paths
            .iter()
            .all(|s| !s.starts_with(['-', '@', '/']) && !s.split('/').any(|c| c == "..")),
        "INVALID_REQUEST"
    );
    let runner = match a["runner"].as_str().unwrap_or("auto") {
        "auto" => detect(&w.path, &paths)?,
        "python" => "unittest",
        s => s,
    };
    let filter = a["filter"].as_str();
    let fast = a["fail_fast"] == true;
    let rerun = a["rerun_failed"] == true;
    ensure!(!rerun || runner == "pytest", "UNSUPPORTED_OPTION");
    let mut argv = Vec::<String>::new();
    let mut reporter = None;
    let bin = match runner {
        "node" => {
            ensure!(!fast, "UNSUPPORTED_OPTION");
            let mut file = tempfile::Builder::new().suffix(".cjs").tempfile()?;
            file.write_all(include_bytes!("../../../src/node-reporter.js"))?;
            argv.push("--test".into());
            argv.push(format!("--test-reporter={}", file.path().display()));
            reporter = Some(file);
            if let Some(s) = filter {
                argv.push(format!("--test-name-pattern={s}"))
            }
            executable("node")
        }
        "pytest" | "unittest" => {
            argv.extend(
                [
                    "-B",
                    "-c",
                    include_str!("../../../src/python-reporter.py"),
                    runner,
                    filter.unwrap_or(""),
                    if fast { "1" } else { "0" },
                ]
                .map(String::from),
            );
            if rerun {
                argv.extend(["--lf".into(), "--lfnf=none".into()])
            }
            executable("python3").or_else(|| executable("python"))
        }
        "make" => {
            ensure!(
                paths.is_empty() && filter.is_none() && !fast,
                "UNSUPPORTED_OPTION"
            );
            argv.push("test".into());
            executable("make")
        }
        "mocha" | "jest" | "vitest" => {
            let opts: &[&str] = match runner {
                "mocha" => &["--reporter", "json"],
                "jest" => &["--json", "--runInBand", "--passWithNoTests"],
                _ => &["run", "--reporter=json", "--passWithNoTests"],
            };
            argv.extend(opts.iter().map(|s| s.to_string()));
            if let Some(f) = filter {
                argv.push(if runner == "mocha" { "--grep" } else { "-t" }.into());
                argv.push(f.into())
            }
            if fast {
                argv.push(
                    if runner == "mocha" {
                        "--bail"
                    } else {
                        "--bail=1"
                    }
                    .into(),
                )
            }
            executable(
                w.path
                    .join("node_modules/.bin")
                    .join(runner)
                    .to_str()
                    .context("INVALID_REQUEST")?,
            )
        }
        _ => bail!("INVALID_REQUEST"),
    }
    .context("RUNNER_NOT_INSTALLED")?;
    argv.extend(paths.iter().map(|s| s.to_string()));
    check(
        rules,
        &format!(
            "{} {}",
            bin.file_name().unwrap().to_string_lossy(),
            argv.join(" ")
        ),
    )?;
    let mut cmd = w.command(&bin)?;
    cmd.args(argv);
    let mut result = run(cmd, Default::default(), None).await?;
    drop(reporter);
    if result["error_code"].is_string() {
        return Ok(result);
    }
    let ok = result["code"] == 0;
    if runner == "make" {
        result["report"] = json!({"runner":runner,"counts_available":false,"target_succeeded":ok});
        result["stdout"] = json!(format!(
            "make test: {} (case counts unavailable)",
            if ok { "succeeded" } else { "failed" }
        ));
        if !ok {
            result["error_code"] = json!("TEST_FAILED")
        }
        return Ok(result);
    }
    let mut data: Value = serde_json::from_str(result["stdout"].as_str().unwrap())
        .map_err(|_| anyhow::anyhow!("REPORT_PARSE_ERROR"))?;
    if let Some(err) = data["error"].as_str() {
        if err == "RUNNER_NOT_INSTALLED" {
            bail!("RUNNER_NOT_INSTALLED")
        }
        bail!("RUNNER_ERROR")
    }
    if runner == "mocha" {
        let items = data["failures"]
            .as_array()
            .context("REPORT_PARSE_ERROR")?
            .iter()
            .take(100)
            .map(|i| json!({"name":i["fullTitle"],"file":i["file"],"message":i["err"]["message"]}))
            .collect::<Vec<_>>();
        data = json!({"succeeded":data["stats"]["passes"],"skipped":data["stats"]["pending"],"failed":data["stats"]["failures"],"failures":items})
    }
    if matches!(runner, "jest" | "vitest") {
        let mut failures = vec![];
        for suite in data["testResults"]
            .as_array()
            .context("REPORT_PARSE_ERROR")?
        {
            for test in suite["assertionResults"]
                .as_array()
                .context("REPORT_PARSE_ERROR")?
            {
                if test["status"] == "failed" && failures.len() < 100 {
                    failures.push(json!({"name":test["fullName"],"file":suite["name"],"message":test["failureMessages"][0]}))
                }
            }
        }
        data = json!({"succeeded":data["numPassedTests"],"skipped":data["numPendingTests"].as_u64().context("REPORT_PARSE_ERROR")?.saturating_add(data["numTodoTests"].as_u64().unwrap_or(0)),"failed":data["numFailedTests"],"failures":failures})
    }
    let count = |k: &str| data[k].as_u64().context("REPORT_PARSE_ERROR");
    let (s, k, f) = (count("succeeded")?, count("skipped")?, count("failed")?);
    let failures = data["failures"].as_array().context("REPORT_PARSE_ERROR")?;
    ensure!(failures.len() as u64 == f.min(100), "REPORT_PARSE_ERROR");
    ensure!(f > 0 || ok, "RUNNER_ERROR");
    ensure!(s > 0 || k > 0 || f > 0, "NO_TESTS_FOUND");
    let mut summary = format!("{s} succeeded / {k} skipped / {f} failed · {runner}");
    for item in failures {
        summary.push_str(&format!(
            "\n{}\n{}",
            item["name"]
                .as_str()
                .context("REPORT_PARSE_ERROR")?
                .chars()
                .take(512)
                .collect::<String>(),
            item["message"]
                .as_str()
                .context("REPORT_PARSE_ERROR")?
                .chars()
                .take(2048)
                .collect::<String>()
        ))
    }
    result["stdout"] = json!(summary);
    result["stderr"] = json!("");
    result["report"] = json!({"runner":runner,"succeeded":s,"skipped":k,"failed":f,"failures":failures,"failures_truncated":f>100});
    if f > 0 {
        result["error_code"] = json!("TEST_FAILED")
    }
    Ok(result)
}
