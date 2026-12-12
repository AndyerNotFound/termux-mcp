"""Small subprocess adapter. No project files, plugins or modules enter Node."""
import contextlib
import io
import json
import os
import sys
import unittest


class Report(unittest.TextTestResult):
    def __init__(self, *args):
        super().__init__(*args)
        self.succeeded = 0

    def addSuccess(self, test):
        self.succeeded += 1
        super().addSuccess(test)


def run_unittest(paths, pattern, fail_fast):
    suite = unittest.TestSuite()
    for target in paths or ['.']:
        loader = unittest.TestLoader()
        if pattern:
            loader.testNamePatterns = ['*' + pattern + '*']
        if os.path.isdir(target):
            suite.addTests(loader.discover(target))
        elif os.path.isfile(target):
            directory, filename = os.path.split(target)
            suite.addTests(loader.discover(directory or '.', pattern=filename))
        else:
            suite.addTests(loader.loadTestsFromName(target))
    result = unittest.TextTestRunner(stream=io.StringIO(), resultclass=Report, failfast=fail_fast).run(suite)
    errors = result.failures + result.errors + [(test, 'Unexpected success') for test in result.unexpectedSuccesses]
    return dict(succeeded=result.succeeded, skipped=len(result.skipped) + len(result.expectedFailures),
                failed=len(errors), failures=[dict(name=str(test)[:512], message=reason[-2048:])
                                              for test, reason in errors[:100]])


class PytestReport:
    def __init__(self):
        self.outcomes = {}
        self.failures = []

    def pytest_runtest_logreport(self, report):
        if report.failed:
            if self.outcomes.get(report.nodeid) != 'failed' and len(self.failures) < 100:
                self.failures.append(dict(name=report.nodeid[:512], message=str(report.longrepr)[-2048:]))
            self.outcomes[report.nodeid] = 'failed'
        elif report.skipped:
            self.outcomes.setdefault(report.nodeid, 'skipped')
        elif report.when == 'call':
            self.outcomes.setdefault(report.nodeid, 'succeeded')


def run_pytest(paths, pattern, fail_fast):
    try:
        import pytest
    except ModuleNotFoundError as exc:
        if exc.name == 'pytest':
            return dict(error='RUNNER_NOT_INSTALLED')
        raise
    plugin = PytestReport()
    options = (['-x'] if fail_fast else []) + (['-k', pattern] if pattern else [])
    code = pytest.main(options + paths, plugins=[plugin])
    if code not in (0, 1, 5):
        return dict(error='RUNNER_ERROR')
    values = list(plugin.outcomes.values())
    if code == 1 and 'failed' not in values:
        return dict(error='RUNNER_ERROR')
    return dict(succeeded=values.count('succeeded'), skipped=values.count('skipped'),
                failed=values.count('failed'), failures=plugin.failures)


if __name__ == '__main__':
    runner, pattern, fail_fast, *paths = sys.argv[1:]
    sys.path.insert(0, os.getcwd())
    run = run_pytest if runner == 'pytest' else run_unittest
    with open(os.devnull, 'w', encoding='utf8') as sink, contextlib.redirect_stdout(sink):
        report = run(paths, pattern, fail_fast == '1')
    print(json.dumps(report))
    sys.exit(1 if report.get('failed') or report.get('error') else 0)
