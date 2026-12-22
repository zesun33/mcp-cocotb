import * as fs from "node:fs/promises";
import * as path from "node:path";
import { ToolRunner } from "../runner.js";
import { parseCocotbXml } from "../parsers/xml.js";
import { generateCocotbMakefile } from "./generate.js";
import { CocotbRunResult } from "../parsers/types.js";

export interface RunCocotbOptions {
  verilogSources: string[];
  toplevel: string;
  pythonModule: string;
  cwd?: string;
  timeoutMs?: number;
  simulator?: string;
  dumpWaves?: boolean;
}

const SUPPORTED_SIMS = ["icarus", "verilator"] as const;
const MIN_VERILATOR = [5, 36] as const;

function parseVerilatorVersion(out: string): [number, number] | null {
  const m = out.match(/Verilator\s+(\d+)\.(\d+)/);
  if (!m) return null;
  return [parseInt(m[1], 10), parseInt(m[2], 10)];
}

export async function runCocotb(
  runner: ToolRunner,
  options: RunCocotbOptions
): Promise<CocotbRunResult> {
  const resolvedDir = options.cwd ? path.resolve(options.cwd) : process.cwd();
  const sim = options.simulator || "icarus";

  const fail = (message: string, processResult?: Awaited<ReturnType<ToolRunner["execute"]>>): CocotbRunResult => ({
    success: false, simulator: sim, totalTests: 0, executedTests: 0, skippedTests: 0,
    passedTests: 0, failedTests: 0, durationSeconds: 0, tests: [], waveFiles: [],
    exitCode: processResult?.exitCode, timedOut: processResult?.timedOut ?? false,
    rawStdout: processResult?.stdout ?? "", rawStderr: processResult?.stderr ?? "", errors: [message],
  });

  if (!(SUPPORTED_SIMS as readonly string[]).includes(sim)) {
    return fail(`Unsupported simulator "${sim}". Supported: ${SUPPORTED_SIMS.join(", ")}.`);
  }

  // cocotb 2.x requires Verilator >= 5.036; fail fast with guidance
  // instead of a cryptic missing-results.xml after a long build.
  if (sim === "verilator") {
    const ver = await runner.execute("verilator", ["--version"], { cwd: resolvedDir });
    const parsed = parseVerilatorVersion(`${ver.stdout}\n${ver.stderr}`);
    if (!parsed || parsed[0] < MIN_VERILATOR[0] || (parsed[0] === MIN_VERILATOR[0] && parsed[1] < MIN_VERILATOR[1])) {
      const have = parsed ? `${parsed[0]}.${parsed[1].toString().padStart(3, "0")}` : "unknown";
      return fail(`SIM=verilator needs Verilator >= 5.036 (cocotb 2.x requirement), found ${have}. Use simulator "icarus" or upgrade Verilator.`, ver);
    }
  }

  // Never reuse a stale XML, compiled DUT, or waveform from a prior invocation.
  const buildRoot = path.join(resolvedDir, "sim_build");
  await fs.mkdir(buildRoot, { recursive: true });
  const runDir = await fs.mkdtemp(path.join(buildRoot, "run-"));
  const relativeDir = path.relative(resolvedDir, runDir);
  const makefileName = path.join(relativeDir, "Makefile");
  const makefilePath = path.join(resolvedDir, makefileName);
  const resultFile = path.join(relativeDir, "results.xml");

  const makefileContent = generateCocotbMakefile({
    verilogSources: options.verilogSources,
    toplevel: options.toplevel,
    pythonModule: options.pythonModule,
    simulator: options.simulator || "icarus",
  });

  try {
    // 1. Write temporary makefile
    await fs.writeFile(makefilePath, makefileContent, "utf-8");

    // 2. Execute make inside container
    const env: Record<string, string> = {
      SIM: sim,
      TOPLEVEL_LANG: "verilog",
      MODULE: options.pythonModule,
      TOPLEVEL: options.toplevel,
    };

    // WAVES=1 makes the stock cocotb makefiles dump FST/VCD (sim_build/).
    if (options.dumpWaves) {
      env["WAVES"] = "1";
    }

    const execRes = await runner.execute(
      "make",
      ["-f", makefileName, `SIM_BUILD=${relativeDir}`, `COCOTB_RESULTS_FILE=${resultFile}`],
      {
        cwd: resolvedDir,
        timeoutMs: options.timeoutMs || 30000,
        env,
      }
    );

    const resultsXmlPath = path.join(resolvedDir, resultFile);
    let result: CocotbRunResult;
    try {
      const xml = await fs.readFile(resultsXmlPath, "utf-8");
      result = parseCocotbXml(xml, execRes.stdout, execRes.stderr);
      result.resultsXmlPath = resultsXmlPath;
    } catch {
      result = fail("Simulation failed: no readable results.xml for this invocation.", execRes);
    }
    result.simulator = sim;
    result.exitCode = execRes.exitCode;
    result.timedOut = execRes.timedOut;
    result.waveFiles = (await fs.readdir(runDir))
      .filter((name) => /\.(fst|vcd|fst\.hier)$/i.test(name))
      .map((name) => path.join(relativeDir, name)).sort();
    if (execRes.timedOut) result.errors.push(`Cocotb run timed out after ${options.timeoutMs || 30000}ms.`);
    else if (execRes.exitCode !== 0) result.errors.push(`Simulation exited with code ${execRes.exitCode}.`);
    result.success = result.success && !execRes.timedOut && execRes.exitCode === 0;
    return result;
  } finally {
    // Cleanup temporary makefile
    try {
      await fs.unlink(makefilePath);
    } catch {
      // Ignore cleanup error
    }
  }
}
