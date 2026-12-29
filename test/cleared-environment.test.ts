import { describe, expect, it } from "vitest";
import { clearsEnvironment, hasOption, isEnvClearOption, isExecClearOption, isProgram, QUOTED_SEPARATOR } from "../src/plugin/cleared-environment.js";
import { withoutQuoted } from "../src/plugin/hooks.js";

describe("isProgram", () => {
  it.each(["env", "ENV", "/usr/bin/env", "(env"])("takes %s for env", (word) => {
    expect(isProgram(word, "env")).toBe(true);
  });
  it.each(["printenv", ".env", "my-env", "my_env", "env2", ""])("does not take %j for env", (word) => {
    expect(isProgram(word, "env")).toBe(false);
  });
});

describe("isEnvClearOption", () => {
  it.each(["-", "-i", "-iv", "-vi", "--ignore-environment", "--ignore", "-S-i", "-vS-", "--split-string=-i", "--split-string=--ignore-environment"])("takes %s", (word) => {
    expect(isEnvClearOption(word)).toBe(true);
  });
  it.each(["-u", "-S", "--unset=X", "--split-string=make", "PATH=/bin", "make", ""])("does not take %j", (word) => {
    expect(isEnvClearOption(word)).toBe(false);
  });
});

describe("isExecClearOption", () => {
  it.each(["-c", "-lc", "-cl"])("takes %s", (word) => {
    expect(isExecClearOption(word)).toBe(true);
  });
  it.each(["-l", "-a", "--c", "c", ""])("does not take %j", (word) => {
    expect(isExecClearOption(word)).toBe(false);
  });
});

describe("hasOption", () => {
  it("reads only the words after the program", () => {
    expect(hasOption("make -i env X=1", "env", isEnvClearOption)).toBe(false);
    expect(hasOption("env X=1 -i make", "env", isEnvClearOption)).toBe(true);
  });
  it("reads a quoted text as words", () => {
    expect(hasOption(`sh -c exec${QUOTED_SEPARATOR}-c${QUOTED_SEPARATOR}make`, "exec", isExecClearOption)).toBe(true);
  });
});

describe("clearsEnvironment", () => {
  it.each(["env -i make", "env - make", "exec -c make", "exec -a -sh -c make", "exec -ax -c make", "eval 'exec ' -c make", "sh -c 'env -i make'"])("sees it in %s", (command) => {
    expect(clearsEnvironment(withoutQuoted(command))).toBe(true);
  });
  it.each(["env X=1 make", "exec make", "exec -a x make", "sh -c 'make'", "printenv -i"])("does not see it in %s", (command) => {
    expect(clearsEnvironment(withoutQuoted(command))).toBe(false);
  });
});
