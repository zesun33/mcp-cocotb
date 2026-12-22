import { XMLParser } from "fast-xml-parser";
import { CocotbRunResult, TestCaseResult, TestStatus } from "./types.js";

export function parseCocotbXml(
  xmlContent: string,
  rawStdout: string = "",
  rawStderr: string = ""
): CocotbRunResult {
  const parser = new XMLParser({
    ignoreAttributes: false,
    attributeNamePrefix: "@_",
    textNodeName: "#text",
  });

  let parsed: any;
  try {
    parsed = parser.parse(xmlContent, true);
  } catch (err: unknown) {
    return {
      success: false,
      totalTests: 0,
      executedTests: 0,
      skippedTests: 0,
      passedTests: 0,
      failedTests: 0,
      durationSeconds: 0,
      tests: [],
      rawStdout,
      rawStderr,
      errors: [`XML Parse Error: ${err instanceof Error ? err.message : String(err)}`],
    };
  }

  const tests: TestCaseResult[] = [];
  const errors: string[] = [];
  function validateCounts(suite: Record<string, unknown>, cases: TestCaseResult[]) {
    const counts = {
      tests: cases.length,
      failures: cases.filter((t) => t.status === "fail").length,
      errors: cases.filter((t) => t.status === "error").length,
      skipped: cases.filter((t) => t.status === "skip").length,
    };
    for (const [key, actual] of Object.entries(counts)) {
      const declared = suite[`@_${key}`];
      if (declared !== undefined && String(declared) !== String(actual)) {
        errors.push(`Inconsistent XML ${key}: declared ${declared}, observed ${actual}.`);
      }
    }
  }
  let totalDuration = 0;

  // Locate testsuite or testsuites
  const suitesRoot = parsed?.testsuites?.testsuite ?? parsed?.testsuite;
  const suitesArray = Array.isArray(suitesRoot) ? suitesRoot : suitesRoot ? [suitesRoot] : [];

  for (const suite of suitesArray) {
    const start = tests.length;
    const casesRoot = suite?.testcase;
    const casesArray = Array.isArray(casesRoot) ? casesRoot : casesRoot ? [casesRoot] : [];

    for (const tc of casesArray) {
      if (!tc?.["@_name"]) {
        errors.push("Missing test case name.");
        continue;
      }
      const name = tc["@_name"];
      const classname = tc["@_classname"] || "unknown_module";
      const timeSeconds = parseFloat(tc["@_time"] || "0") || 0;
      totalDuration += timeSeconds;

      let status: TestStatus = "pass";
      let failureMessage: string | undefined;
      let failureType: string | undefined;
      let traceback: string | undefined;

      if (tc.failure !== undefined) {
        status = "fail";
        failureMessage = tc.failure["@_message"];
        failureType = tc.failure["@_type"];
        traceback = typeof tc.failure === "string" ? tc.failure : tc.failure["#text"];
      } else if (tc.error !== undefined) {
        status = "error";
        failureMessage = tc.error["@_message"];
        failureType = tc.error["@_type"];
        traceback = typeof tc.error === "string" ? tc.error : tc.error["#text"];
      } else if (tc.skipped !== undefined) {
        status = "skip";
      }

      tests.push({
        name,
        classname,
        timeSeconds,
        status,
        failureMessage: failureMessage?.trim(),
        failureType: failureType?.trim(),
        traceback: traceback == null ? undefined : String(traceback).trim(),
      });
    }
    validateCounts(suite, tests.slice(start));
  }
  if (parsed.testsuites) validateCounts(parsed.testsuites, tests);

  const failedTests = tests.filter((t) => t.status === "fail" || t.status === "error").length;
  const passedTests = tests.filter((t) => t.status === "pass").length;

  const skippedTests = tests.filter((t) => t.status === "skip").length;
  const executedTests = passedTests + failedTests;
  if (!executedTests) errors.push("No tests executed in this report.");
  for (const t of tests) {
    if (t.status === "fail" || t.status === "error") {
      const msg = t.failureMessage ? `: ${t.failureMessage}` : "";
      errors.push(`${t.name} (${t.classname})${msg}`);
    }
  }

  return {
    success: errors.length === 0,
    executedTests,
    skippedTests,
    totalTests: tests.length,
    passedTests,
    failedTests,
    durationSeconds: totalDuration,
    tests,
    rawStdout,
    rawStderr,
    errors,
  };
}
