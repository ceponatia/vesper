"""Exercise plan selection against disposable Git repos; no app/deps/services."""
from __future__ import annotations

import importlib.util
import os
from pathlib import Path
import subprocess
import tempfile
import unittest

ENTRYPOINT = Path(__file__).resolve().parent.parent / "scripts" / "scoped-preflight.py"
SPEC = importlib.util.spec_from_file_location("scoped_preflight", ENTRYPOINT)
assert SPEC and SPEC.loader
PREFLIGHT = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(PREFLIGHT)


class PlanTest(unittest.TestCase):
    def setUp(self) -> None:
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        self.git("init", "--quiet", "--initial-branch=main")
        self.git("config", "user.email", "preflight@example.invalid")
        self.git("config", "user.name", "Preflight fixture")
        self.git("config", "commit.gpgsign", "false")
        self.git("config", "core.hooksPath", os.devnull)

    def git(self, *args: str) -> None:
        subprocess.run(["git", *args], cwd=self.root, check=True, capture_output=True)

    def write(self, path: str, source: str) -> None:
        file = self.root / path
        file.parent.mkdir(parents=True, exist_ok=True)
        file.write_text(source)

    def snapshot(self) -> None:
        self.git("add", ".")
        self.git("commit", "--quiet", "-m", "Fixture")
        self.git("update-ref", "refs/remotes/origin/main", "HEAD")

    def test_plans_current_diff_and_immediate_caller_tests_and_mocks(self) -> None:
        helper = "apps/web/src/lib/helper.ts"
        direct_mock = "apps/web/src/lib/other.test.ts"
        caller_test = "apps/web/src/lib/use-helper.test.tsx"
        self.write(helper, "export const helper = () => 1;")
        self.write(direct_mock, 'vi.mock( "@/lib/helper", () => ({ helper: () => 1 }));')
        self.write("apps/web/src/lib/use-helper.ts", 'export { helper } from "./helper.js";')
        self.write(caller_test, 'import { helper } from "./use-helper";')
        self.write("apps/web/src/lib/health.int.test.ts", 'import "./helper";')
        self.write("packages/contracts/src/unrelated.ts", "export const unrelated = 1;")
        self.write(".gitignore", "ignored.ts\n")
        self.snapshot()
        self.write(helper, "export const helper = (): number | null => null;")
        self.write("ignored.ts", "not in scope")

        plan = PREFLIGHT.make_plan(self.root)

        self.assertEqual(plan["lint"], [helper])
        self.assertEqual(plan["owners"], ["apps/web"])
        self.assertEqual(plan["tests"], [direct_mock, caller_test])
        self.assertEqual(plan["broad"], [])

    def test_deleted_targets_and_untracked_changes_and_cross_package_callers(self) -> None:
        helper = "packages/example/src/index.ts"
        test = "apps/web/src/lib/consumer.test.ts"
        self.write("packages/example/package.json", '{"name":"@vesper/example","exports":{".":"./src/index.ts"}}')
        self.write(helper, "export const item = 1;")
        self.write("apps/web/src/lib/consumer.ts", 'export { item } from "@vesper/example";')
        self.snapshot()
        (self.root / helper).unlink()
        self.write(test, 'import "./consumer";')

        plan = PREFLIGHT.make_plan(self.root)

        self.assertEqual(plan["lint"], [test])
        self.assertEqual(plan["owners"], ["apps/web", "packages/example"])
        self.assertEqual(plan["tests"], [test])

    def test_defers_typecheck_and_tests_for_broad_configuration_changes(self) -> None:
        self.write("packages/example/package.json", '{"name":"@vesper/example"}')
        self.snapshot()
        self.write("packages/example/package.json", '{"name":"@vesper/new-name"}')
        plan = PREFLIGHT.make_plan(self.root)
        self.assertEqual(plan["broad"], ["packages/example/package.json"])


class UnitArgumentsTest(unittest.TestCase):
    def test_selected_paths_are_positional_filters_not_post_separator_arguments(self) -> None:
        root_args = PREFLIGHT.unit_arguments(".", ["apps/web/src/helper.test.ts"])
        package_args = PREFLIGHT.unit_arguments("packages/example", ["packages/example/src/helper.test.ts"])
        self.assertEqual(root_args, (
            "run", "--project=app", "--maxWorkers=1", "--no-file-parallelism", "./apps/web/src/helper.test.ts",
        ))
        self.assertEqual(package_args, (
            "run", "--maxWorkers=1", "--no-file-parallelism", "./src/helper.test.ts",
        ))


if __name__ == "__main__":
    unittest.main()
