import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { ToolRunner } from "../src/runner.js";
import { runCocotb } from "../src/tools/run.js";
import { runListTests } from "../src/tools/list.js";
import { generateCocotbMakefile } from "../src/tools/generate.js";
import { getCocotbToolchainInfo } from "../src/tools/toolchain.js";

const runner = new ToolRunner();
const fixturesDir = path.resolve("fixtures");

test("Integration: cocotb_toolchain_info probes container Cocotb and Python", async () => {
  const info = await getCocotbToolchainInfo(runner);
  assert.equal(info.runtime, "podman");
  assert.ok(info.cocotbVersion.includes("2."), `Expected Cocotb 2.x, got: ${info.cocotbVersion}`);
  assert.ok(info.pythonVersion.includes("3.12"), `Expected Python 3.12, got: ${info.pythonVersion}`);
  assert.ok(info.simulator.includes("iverilog"));
});

test("Integration: cocotb_list_tests discovers tests in test_dff.py", async () => {
  const res = await runListTests("test_dff.py", fixturesDir);
  assert.equal(res.totalTests, 3);
  assert.ok(res.tests.some((t) => t.name === "test_dff_reset"));
  assert.ok(res.tests.some((t) => t.name === "test_dff_toggle"));
});

test("Integration: verilator backend runs test_dff when Verilator >= 5.036", async () => {
  const res = await runCocotb(runner, {
    verilogSources: ["dff.v"],
    toplevel: "dff",
    pythonModule: "test_dff",
    cwd: fixturesDir,
    timeoutMs: 120000,
    simulator: "verilator",
  });

  assert.equal(res.simulator, "verilator");
  assert.ok(res.totalTests >= 3, `Expected tests, got ${res.totalTests}: ${res.errors.join("; ")}`);
  assert.equal(res.failedTests, 1, `Expected 1 failing test, got ${res.failedTests}`);
});

test("Integration: unsupported simulator is rejected without spawning builds", async () => {
  const res = await runCocotb(runner, {
    verilogSources: ["dff.v"],
    toplevel: "dff",
    pythonModule: "test_dff",
    cwd: fixturesDir,
    simulator: "questa",
  });

  assert.equal(res.success, false);
  assert.ok(res.errors.some((e) => e.includes("Unsupported simulator")));
});

test("Integration: dump_waves collects FST dumps via WAVES=1", async () => {
  const res = await runCocotb(runner, {
    verilogSources: ["dff.v"],
    toplevel: "dff",
    pythonModule: "test_dff",
    cwd: fixturesDir,
    timeoutMs: 60000,
    dumpWaves: true,
  });

  assert.ok(res.totalTests >= 3);
  assert.ok(
    (res.waveFiles ?? []).some((f) => f.endsWith(".fst") || f.endsWith(".vcd")),
    `Expected wave dumps, got: ${JSON.stringify(res.waveFiles)}`
  );
});

test("Integration: cocotb_generate_runner produces valid Makefile", () => {
  const makefile = generateCocotbMakefile({
    verilogSources: ["dff.v"],
    toplevel: "dff",
    pythonModule: "test_dff",
    simulator: "icarus",
  });

  assert.ok(makefile.includes("TOPLEVEL = dff"));
  assert.ok(makefile.includes("MODULE = test_dff"));
  assert.ok(makefile.includes("Makefile.sim"));

  const vlt = generateCocotbMakefile({
    verilogSources: ["dff.v"],
    toplevel: "dff",
    pythonModule: "test_dff",
    simulator: "verilator",
  });
  assert.ok(vlt.includes("COMPILE_ARGS += --timing"), "Verilator builds need --timing for Clock/Timer tests");
});

test("Integration: cocotb_run compiles and executes test_dff against dff.v", async () => {
  const res = await runCocotb(runner, {
    verilogSources: ["dff.v"],
    toplevel: "dff",
    pythonModule: "test_dff",
    cwd: fixturesDir,
    timeoutMs: 40000,
  });

  assert.deepEqual([res.totalTests, res.executedTests, res.skippedTests], [3, 3, 0]);
  assert.equal(res.success, false);
  assert.ok(res.passedTests >= 2, `Expected at least 2 passing tests, got ${res.passedTests}`);
  assert.equal(res.failedTests, 1, `Expected 1 failing test, got ${res.failedTests}`);

  const failingTest = res.tests.find((t) => t.status === "fail");
  assert.ok(failingTest, "Should capture failing test");
  assert.equal(failingTest.name, "test_dff_failing_assert");
  assert.ok(failingTest.traceback?.includes("INTENTIONAL_ASSERTION_FAILURE"));
});

test("Integration: a failed elaboration never picks up either legacy XML or old waveforms", async () => {
  const dir = await fs.mkdtemp(path.join(fixturesDir, "stale-"));
  try {
    await fs.copyFile(path.join(fixturesDir, "dff.v"), path.join(dir, "dff.v"));
    await fs.mkdir(path.join(dir, "sim_build"));
    const old = '<testsuite><testcase name="stale"/></testsuite>';
    for (const target of [dir, path.join(dir, "sim_build")]) {
      await fs.writeFile(path.join(target, "results.xml"), old);
      await fs.writeFile(path.join(target, "stale.vcd"), "stale");
    }
    const r = await runCocotb(runner, { verilogSources: ["dff.v"], toplevel: "missing_dut",
      pythonModule: "test_dff", cwd: dir, dumpWaves: true });
    assert.equal(r.success, false);
    assert.notEqual(r.exitCode, 0);
    assert.equal(r.totalTests, 0);
    assert.equal(r.executedTests, 0);
    assert.deepEqual(r.waveFiles, []);
    assert.equal(await fs.readFile(path.join(dir, "results.xml"), "utf8"), old);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("Integration: a fresh mixed report counts only the executed test as a pass", async () => {
  const r = await runCocotb(runner, { verilogSources: ["dff.v"], toplevel: "dff",
    pythonModule: "test_mixed", cwd: fixturesDir });
  assert.equal(r.success, true, r.errors.join(", "));
  assert.equal(r.timedOut, false);
  assert.equal(r.exitCode, 0);
  assert.deepEqual([r.totalTests, r.executedTests, r.passedTests, r.failedTests, r.skippedTests], [2, 1, 1, 0, 1]);
});
