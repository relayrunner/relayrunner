import { describe, expect, test } from "vitest";
import { REPORT_ARTIFACT, testsFromJUnit, xmlFiles } from "./junit.ts";
import { zip } from "./zip.test-helper.ts";

describe("testsFromJUnit", () => {
  test("names Maven's and Gradle's failures and errors, not passes or skips", () => {
    expect(
      testsFromJUnit(`<?xml version="1.0"?>
<testsuite name="com.acme.CartTest" tests="4">
  <testcase name="adds" classname="com.acme.CartTest" time="0.1"/>
  <testcase name="totals" classname="com.acme.CartTest">
    <failure message="expected &lt;2> but was &lt;3>" type="AssertionError">at CartTest.java:12</failure>
  </testcase>
  <testcase name="pays" classname="com.acme.CartTest"><error type="NPE"/></testcase>
  <testcase name="later" classname="com.acme.CartTest"><skipped/></testcase>
  <testcase name="flaky" classname="com.acme.CartTest"><flakyFailure type="x"/></testcase>
</testsuite>`),
    ).toEqual(["com.acme.CartTest.totals", "com.acme.CartTest.pays"]);
  });

  test("doesn't repeat a class the name already has, and cuts the checkout's path", () => {
    expect(
      testsFromJUnit(`<testsuites><testsuite>
<testcase classname="Acme.Tests.Cart" name="Acme.Tests.Cart.Adds(a: &quot;x&gt;y&quot;)"><failure/></testcase>
<testcase classname="cart adds &#x2713;" name="cart adds &#x2713;"><failure/></testcase>
<testcase name="testAdds" classname="App\\CartTest" file="/home/runner/work/shop/shop/tests/CartTest.php"><error/></testcase>
<testcase name="a > b" file="test/a.js"><failure/></testcase>
</testsuite></testsuites>`),
    ).toEqual([
      'Acme.Tests.Cart.Adds(a: "x>y")',
      "cart adds ✓",
      "tests/CartTest.php > App\\CartTest.testAdds",
      "test/a.js > a > b",
    ]);
  });

  test("keeps a test whose failure message is very long", () => {
    const message = "at Cart.java ".repeat(10_000);
    expect(
      testsFromJUnit(`<testcase name="totals"><failure message="${message}"/></testcase>`),
    ).toEqual(["totals"]);
  });

  test("isn't fooled by what a test printed", () => {
    expect(
      testsFromJUnit(`<testsuite>
<testcase name="passes"><system-out><![CDATA[<failure/></testcase><testcase name="fake"><failure/>]]></system-out></testcase>
<!-- <testcase name="old"><failure/></testcase> -->
</testsuite>`),
    ).toEqual([]);
  });
});

describe("hostile reports", () => {
  test("are read in one pass", () => {
    const started = Date.now();
    for (const piece of ['<testcase "', "<testcase ", "<![CDATA[", "<!--", '<testcase name="a">'])
      testsFromJUnit(piece.repeat(Math.ceil((4 * 1024 * 1024) / piece.length)));
    testsFromJUnit(`<testcase ${"a".repeat(4 * 1024 * 1024)}><failure/></testcase>`);
    testsFromJUnit(`<testcase name="x" file="${"/work/a".repeat(500_000)}"><failure/></testcase>`);
    expect(Date.now() - started).toBeLessThan(5_000);
  });
});

describe("xmlFiles", () => {
  test("reads a zip's XML files, deflated or stored, and leaves the rest", () => {
    for (const store of [false, true])
      expect(
        xmlFiles(
          zip({ "a/TEST-a.xml": "<a/>", "trace.png": "x", "b.XML": "<b/>" }, { store }),
          "j",
        ),
      ).toEqual(["<a/>", "<b/>"]);
  });

  test("reads a file uploaded unzipped, and nothing from what isn't a report", () => {
    const bytes = new TextEncoder().encode("<testsuite></testsuite>");
    expect(xmlFiles(bytes, "junit.xml")).toEqual(["<testsuite></testsuite>"]);
    expect(xmlFiles(bytes, "junit.log")).toEqual([]);
    expect(xmlFiles(zip({ "a.xml": "<a/>" }).subarray(0, 40), "junit")).toEqual([]);
  });

  test("stops at 8 MB unzipped", () => {
    const big = "x".repeat(5 * 1024 * 1024);
    expect(xmlFiles(zip({ "a.xml": big, "b.xml": big, "c.xml": "<c/>" }), "j")).toEqual([
      big,
      "<c/>",
    ]);
  });
});

test("only artifacts named like test reports are read", () => {
  const named = ["junit", "junit.xml", "surefire-reports", "test-results-linux", "TestReport"];
  for (const name of named) expect(REPORT_ARTIFACT.test(name)).toBe(true);
  for (const name of ["dist", "coverage", "playwright-report", "logs", "release"])
    expect(REPORT_ARTIFACT.test(name)).toBe(false);
});
