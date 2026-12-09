import { test, expect } from "bun:test"
import { readFileSync } from "node:fs"

const workflow = readFileSync(new URL("../.github/workflows/dependency-review.yml", import.meta.url), "utf8")

test("dependency security audit does not depend on optional GitHub Dependency Graph", () => {
  expect(workflow).toContain("npm ci --ignore-scripts --no-audit --no-fund")
  expect(workflow).toContain("npm audit --audit-level=moderate")
  expect(workflow).not.toContain("continue-on-error")
  expect(workflow).not.toMatch(/npm audit[^\n]*(?:\|\||\|\s*true)/)
  const audit = workflow.slice(workflow.indexOf("- name: Audit all locked"), workflow.indexOf("- name: Additional native"))
  expect(audit).not.toContain("if:")
  expect(workflow).toContain("if: vars.ENABLE_GITHUB_DEPENDENCY_REVIEW == 'true'")
  expect(workflow).toContain("fail-on-severity: moderate")
})
