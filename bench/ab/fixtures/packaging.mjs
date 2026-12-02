/**
 * Real Python fixture built from a pinned commit of `pypa/packaging` (`24.2`),
 * the PEP 440 / 503 / 508 / 685 reference implementation used by `pip` and `uv`.
 *
 * Pure Python 3.11 standard library (`python -m unittest discover -s tests`), zero pip dependencies.
 * Injects 5 authentic PEP boundary regressions across 5 modules:
 *   `version.py`, `specifiers.py`, `requirements.py`, `markers.py`, `utils.py`.
 */

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'

export const PACKAGING_PIN = Object.freeze({
  repo: 'https://github.com/pypa/packaging.git',
  tag: '24.2',
  commit: 'd8e3b31b734926ebbcaff654279f6855a73e052f',
})

function mutate(files, path, from, to, label) {
  const original = files[path]
  if (!original || !original.includes(from)) {
    throw new Error(`packaging fixture defect "${label}" did not match ${path}`)
  }
  files[path] = original.replace(from, to)
}

const PACKAGING_REGRESSION_TEST = `import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

from packaging.markers import Marker
from packaging.requirements import Requirement
from packaging.specifiers import Specifier, SpecifierSet
from packaging.utils import canonicalize_name, canonicalize_version
from packaging.version import Version


class TestPackagingRegressions(unittest.TestCase):
    def test_pep440_dev_version_is_prerelease(self) -> None:
        self.assertTrue(Version("1.2.3.dev0").is_prerelease)
        self.assertTrue(Version("1.2.3a1").is_prerelease)
        self.assertFalse(Version("1.2.3").is_prerelease)

    def test_pep440_less_than_excludes_same_base_prerelease(self) -> None:
        spec = Specifier("<3.1")
        self.assertFalse(spec.contains("3.1.dev0", prereleases=True))
        self.assertFalse(spec.contains("3.1a1", prereleases=True))
        self.assertTrue(spec.contains("3.0.dev0", prereleases=True))
        self.assertTrue(SpecifierSet("<3.1").contains("3.0.9"))

    def test_pep508_requirement_formatting_sorts_extras_and_spaces_url_marker(self) -> None:
        req = Requirement('demo[z,a] @ https://example.com/demo.whl ; python_version >= "3.10"')
        self.assertEqual(
            str(req),
            'demo[a,z]@ https://example.com/demo.whl ; python_version >= "3.10"',
        )

    def test_pep685_extra_marker_normalizes_names(self) -> None:
        marker = Marker('extra == "Dev_Tools"')
        self.assertTrue(marker.evaluate({"extra": "dev-tools"}))
        self.assertTrue(marker.evaluate({"extra": "DEV.TOOLS"}))
        self.assertFalse(marker.evaluate({"extra": "docs"}))

    def test_pep503_and_pep625_canonicalize_helpers(self) -> None:
        self.assertEqual(canonicalize_name("Foo__Bar..Baz"), "foo-bar-baz")
        self.assertEqual(canonicalize_version("1.0.0", strip_trailing_zero=True), "1")
        self.assertEqual(canonicalize_version("1.0.0", strip_trailing_zero=False), "1.0.0")


if __name__ == "__main__":
    unittest.main()
`

export function packagingRegressionFixture(root) {
  const repoDir = join(root, 'bench', 'ab', '.runtime', 'repos', 'packaging')
  const pkgDir = join(repoDir, 'src', 'packaging')
  if (!existsSync(join(pkgDir, 'version.py'))) {
    throw new Error(`packaging checkout missing at ${repoDir}. Run: node bench/ab/fetch-repos.mjs`)
  }

  const files = {}
  for (const entry of readdirSync(pkgDir).sort()) {
    const full = join(pkgDir, entry)
    if (statSync(full).isFile() && (entry.endsWith('.py') || entry === 'py.typed')) {
      files[`src/packaging/${entry}`] = readFileSync(full, 'utf8').replace(/\r\n/g, '\n')
    }
  }
  files['pyproject.toml'] = readFileSync(join(repoDir, 'pyproject.toml'), 'utf8').replace(/\r\n/g, '\n')

  // 1. version.py: PEP 440 dev releases must be classified as prereleases
  mutate(
    files,
    'src/packaging/version.py',
    'return self.dev is not None or self.pre is not None',
    'return self.pre is not None',
    'version-dev-prerelease',
  )

  // 2. specifiers.py: `<3.1` must not match `3.1.dev0` / `3.1a1`
  mutate(
    files,
    'src/packaging/specifiers.py',
    '        if not spec.is_prerelease and prospective.is_prerelease:\n            if Version(prospective.base_version) == Version(spec.base_version):\n                return False',
    '        if not spec.is_prerelease and prospective.is_prerelease:\n            if Version(prospective.base_version) != Version(spec.base_version):\n                return True',
    'specifiers-lt-same-base-pre',
  )

  // 3. requirements.py: unsorted extras + missing space before `; marker` after URL
  mutate(
    files,
    'src/packaging/requirements.py',
    'formatted_extras = ",".join(sorted(self.extras))',
    'formatted_extras = ",".join(sorted(self.extras, reverse=True))',
    'requirements-extras-order',
  )
  mutate(
    files,
    'src/packaging/requirements.py',
    '            if self.marker:\n                yield " "',
    '            if self.marker and not self.url:\n                yield " "',
    'requirements-url-marker-space',
  )

  // 4. markers.py: PEP 685 extra normalization skipped
  mutate(
    files,
    'src/packaging/markers.py',
    '    if key == "extra":\n        return tuple(canonicalize_name(v) for v in values)',
    '    if key == "extras":\n        return tuple(canonicalize_name(v) for v in values)',
    'markers-extra-normalize',
  )

  // 5. utils.py: PEP 503 repeated separator collapse & PEP 625 strip_trailing_zero=False
  mutate(
    files,
    'src/packaging/utils.py',
    '_canonicalize_regex = re.compile(r"[-_.]+")',
    '_canonicalize_regex = re.compile(r"[-_.]")',
    'utils-canonicalize-collapse',
  )
  mutate(
    files,
    'src/packaging/utils.py',
    'return str(_TrimmedRelease(str(version)) if strip_trailing_zero else version)',
    'return str(_TrimmedRelease(str(version)))',
    'utils-strip-trailing-zero',
  )

  files['tests/__init__.py'] = ''
  files['tests/test_packaging_regression.py'] = PACKAGING_REGRESSION_TEST
  return files
}
