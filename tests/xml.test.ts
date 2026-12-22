import test from "node:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { ToolRunner } from "../src/runner.js";
import { runCocotb } from "../src/tools/run.js";
import assert from "node:assert/strict";
import { parseCocotbXml } from "../src/parsers/xml.js";

test("parseCocotbXml parses passing Cocotb JUnit report", () => {
  const xml = `
<testsuites name="results">
  <testsuite name="all" package="all">
    <property name="random_seed" value="1725530000"/>
    <testcase classname="test_dff" name="test_dff_reset" time="0.005" sim_time_ns="20.0" ratio_time="4000.0" />
    <testcase classname="test_dff" name="test_dff_toggle" time="0.008" sim_time_ns="35.0" ratio_time="4375.0" />
  </testsuite>
</testsuites>
`;

  const res = parseCocotbXml(xml);
  assert.equal(res.success, true);
  assert.equal(res.totalTests, 2);
  assert.equal(res.passedTests, 2);
  assert.equal(res.failedTests, 0);
  assert.equal(res.tests[0].name, "test_dff_reset");
  assert.equal(res.tests[0].status, "pass");
  assert.equal(res.tests[1].name, "test_dff_toggle");
  assert.equal(res.tests[1].status, "pass");
});

test("parseCocotbXml parses failing assertions with tracebacks", () => {
  const xml = `
<testsuites name="results">
  <testsuite name="all" package="all">
    <testcase classname="test_dff" name="test_dff_reset" time="0.005" sim_time_ns="20.0" />
    <testcase classname="test_dff" name="test_dff_failing" time="0.003" sim_time_ns="20.0">
      <failure message="assert 0 == 1" type="AssertionError">
Traceback (most recent call last):
  File "/workspace/test_dff.py", line 42, in test_dff_failing
    assert dut.q.value == 1
AssertionError: assert 0 == 1
      </failure>
    </testcase>
  </testsuite>
</testsuites>
`;

  const res = parseCocotbXml(xml);
  assert.equal(res.success, false);
  assert.equal(res.totalTests, 2);
  assert.equal(res.passedTests, 1);
  assert.equal(res.failedTests, 1);

  const failed = res.tests.find((t) => t.status === "fail");
  assert.ok(failed, "Failed test must be present");
  assert.equal(failed.name, "test_dff_failing");
  assert.equal(failed.failureType, "AssertionError");
  assert.ok(failed.traceback?.includes("AssertionError: assert 0 == 1"));
});

test("empty XML tags, errors and skips are counted as reported, never as passes", () => {
  const xml = `<testsuite>
    <testcase name="one"/><testcase name="two"><skipped/></testcase>
    <testcase name="three"><failure/></testcase><testcase name="four"><error/></testcase>
  </testsuite>`;
  const r = parseCocotbXml(xml);
  assert.equal(r.success, false);
  assert.deepEqual([r.totalTests, r.executedTests, r.passedTests, r.failedTests, r.skippedTests], [4,3,1,2,1]);
  assert.deepEqual(r.tests.map((t) => t.status), ["pass", "skip", "fail", "error"]);
});

test("empty, truncated, and skipped-only reports do not constitute a test run", () => {
  for (const xml of ["", "<testsuite/>", '<testsuite><testcase name="x"/>',
    '<testsuite><testcase name="x"><skipped/></testcase></testsuite>']) {
    const r = parseCocotbXml(xml);
    assert.equal(r.success, false);
    assert.equal(r.executedTests, 0);
    assert.ok(r.errors.length > 0);
  }
});

test("a fresh passing XML cannot override timeout or nonzero exit", async () => {
  const cwd = await fs.mkdtemp(path.resolve("fixtures", "process-"));
  try {
    for (const [exitCode, timedOut, success] of [[0, false, true], [1, false, false], [0, true, false]] as const) {
      const runner = new ToolRunner();
      runner.execute = async (_cmd, args) => {
        const output = args.find((a) => a.startsWith("COCOTB_RESULTS_FILE="))!.split("=")[1];
        await fs.writeFile(path.join(cwd, output), '<testsuite><testcase name="x"/></testsuite>');
        return { stdout: "", stderr: "", exitCode, timedOut };
      };
      const r = await runCocotb(runner, { verilogSources: ["x.v"], toplevel: "x", pythonModule: "test_x", cwd });
      assert.equal(r.executedTests, 1);
      assert.equal(r.success, success);
      assert.equal(r.errors.length === 0, success);
    }
  } finally {
    await fs.rm(cwd, { recursive: true, force: true });
  }
});

test("declared XML counts must match actual cases in each suite and the aggregate", () => {
  const suite = '<testsuite tests="1" failures="0"><testcase name="x"/></testsuite>';
  assert.equal(parseCocotbXml(suite).success, true);
  for (const xml of [suite.replace('failures="0"', 'failures="1"'),
    `<testsuites tests="2">${suite}</testsuites>`]) {
    const r = parseCocotbXml(xml);
    assert.equal(r.success, false);
    assert.match(r.errors.join(" "), /Inconsistent XML/);
  }
});
