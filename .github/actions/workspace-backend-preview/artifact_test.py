import hashlib
import io
import json
import os
import stat
import subprocess
import tempfile
import unittest
from pathlib import Path
from urllib.error import HTTPError
from zipfile import ZipFile, ZipInfo

from artifact import (
    ARTIFACT_API, CLAIMED_INPUTS, InvalidArtifact, download_claimed_image, download_image, stage_claimed,
    unpack_image,
)


def claimed_name(env):
    return f"workspace-preview-pr-{env['PR_NUMBER']}-{env['GIT_SHA']}-{env['GITHUB_RUN_ATTEMPT']}-{env['BUILD_GENERATION']}"


def sha256(data):
    return hashlib.sha256(data).hexdigest()


def zip_bytes(members):
    data = io.BytesIO()
    with ZipFile(data, "w") as archive:
        for member, content in members:
            archive.writestr(member, content)
    return data.getvalue()


class GitHubArtifact:
    def __init__(self, env, image, **metadata):
        self.zip = zip_bytes([("image.tar", image)])
        self.location = "https://example.blob.core.windows.net/signed"
        self.base = f"{ARTIFACT_API}/{env['ARTIFACT_ID']}"
        self.downloaded = False
        env["ARTIFACT_DIGEST"] = sha256(self.zip)
        self.metadata = {
            "id": int(env["ARTIFACT_ID"]),
            "name": f"workspace-backend-pr-{env['PR_NUMBER']}-{env['GIT_SHA']}-{env['GITHUB_RUN_ATTEMPT']}",
            "expired": False,
            "size_in_bytes": len(self.zip),
            "digest": f"sha256:{sha256(self.zip)}",
            "workflow_run": {
                "id": int(env["GITHUB_RUN_ID"]),
                "repository_id": 1015951989,
                "head_repository_id": 1015951989,
                "head_branch": "main",
                "head_sha": env["GITHUB_WORKFLOW_SHA"],
            },
            **metadata,
        }

    def open(self, request, timeout):
        if request.full_url == self.location:
            assert request.get_header("Authorization") is None
            self.downloaded = True
            response = io.BytesIO(self.zip)
            response.status = 200
            return response
        assert request.get_header("Authorization") == "Bearer stub-github-token"
        if request.full_url == self.base:
            return io.BytesIO(json.dumps(self.metadata).encode())
        assert request.full_url == f"{self.base}/zip"
        raise HTTPError(request.full_url, 302, "Found", {"Location": self.location}, None)


class ArtifactTest(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.directory = Path(temporary.name)
        self.image = b"opaque candidate image bytes"
        self.env = {
            "ARTIFACT_ID": "501",
            "GITHUB_RUN_ID": "89",
            "GITHUB_RUN_ATTEMPT": "2",
            "PR_NUMBER": "45",
            "GIT_SHA": "b" * 40,
            "GITHUB_WORKFLOW_SHA": "a" * 40,
            "IMAGE_TAR_DIGEST": sha256(self.image),
            "GH_TOKEN": "stub-github-token",
            "RUNNER_TEMP": temporary.name,
        }

    def test_downloads_exact_artifact_bytes_and_keeps_token_out_of_redirect(self):
        provider = GitHubArtifact(self.env, self.image)
        image = Path(download_image(self.env, provider))
        self.assertEqual(image.read_bytes(), self.image)
        self.assertEqual(list(image.parent.iterdir()), [image])

    def test_rejects_wrong_run_attempt_head_repo_and_digest_before_download(self):
        for change in (
            {"id": 502}, {"name": "another-attempt"}, {"expired": True},
            {"size_in_bytes": 513 * 1024 * 1024}, {"digest": "sha256:" + "0" * 64},
        ):
            with self.subTest(change=change):
                provider = GitHubArtifact(self.env, self.image, **change)
                with self.assertRaisesRegex(InvalidArtifact, "run and attempt"):
                    download_image(self.env, provider)
                self.assertFalse(provider.downloaded)
        for change in (
            {"id": 90}, {"head_branch": "candidate"}, {"repository_id": 1},
            {"head_repository_id": 1}, {"head_sha": "c" * 40},
        ):
            with self.subTest(change=change):
                provider = GitHubArtifact(self.env, self.image)
                provider.metadata["workflow_run"].update(change)
                with self.assertRaisesRegex(InvalidArtifact, "run and attempt"):
                    download_image(self.env, provider)
                self.assertFalse(provider.downloaded)

    def test_rejects_tampered_archive_bytes_and_a_different_inner_digest(self):
        provider = GitHubArtifact(self.env, self.image)
        provider.zip = provider.zip[:-1] + b"!"
        with self.assertRaisesRegex(InvalidArtifact, "digest differs"):
            download_image(self.env, provider)
        provider = GitHubArtifact(self.env, self.image)
        self.env["IMAGE_TAR_DIGEST"] = "0" * 64
        with self.assertRaisesRegex(InvalidArtifact, "digest differs"):
            download_image(self.env, provider)

    def test_rejects_archive_paths_links_and_extra_members(self):
        symlink = ZipInfo("image.tar")
        symlink.create_system = 3
        symlink.external_attr = (stat.S_IFLNK | 0o777) << 16
        for members in (
            [("../image.tar", self.image)], [(symlink, b"elsewhere")],
            [("image.tar", self.image), ("other.sh", b"unexpected")],
        ):
            with self.subTest(members=members):
                archive = self.directory / "artifact.zip"
                archive.write_bytes(zip_bytes(members))
                image = self.directory / "image.tar"
                with self.assertRaises(InvalidArtifact):
                    unpack_image(archive, image, sha256(self.image))
                self.assertFalse(image.exists())

    def test_registry_transfer_passes_the_archive_and_requires_a_digest(self):
        archive = self.directory / "image.tar"
        archive.write_bytes(self.image)
        output = self.directory / "output"
        crane = self.directory / "crane"
        crane.write_text(
            '#!/usr/bin/env bash\nset -euo pipefail\n'
            'if [[ "$1" == auth ]]; then\n'
            '  [[ "$2 $3 $4 $5 $6" == "login europe-west1-docker.pkg.dev --username oauth2accesstoken --password-stdin" ]]\n'
            '  [[ "$(cat)" == stub-google-token ]]\n'
            '  exit\nfi\n'
            '[[ "$1" == push && "$2" == "$IMAGE_ARCHIVE" && -f "$2" ]]\n'
            '[[ "$3" == "europe-west1-docker.pkg.dev/deskohub-workspace-sandbox/workspace-backend-preview/backend:pr-$PR_NUMBER-$GIT_SHA-$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT" ]]\n'
            'printf "%s\\n" "$CRANE_RESULT"\n'
        )
        crane.chmod(0o700)
        ref = "europe-west1-docker.pkg.dev/deskohub-workspace-sandbox/workspace-backend-preview/backend@sha256:" + "1" * 64
        env = {
            **os.environ, **self.env, "CRANE": str(crane), "IMAGE_ARCHIVE": str(archive),
            "GITHUB_OUTPUT": str(output), "GOOGLE_ACCESS_TOKEN": "stub-google-token", "CRANE_RESULT": ref,
        }
        script = Path(__file__).with_name("publish-image.sh")
        result = subprocess.run(["bash", script], env=env, capture_output=True, check=False)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(output.read_text(), f"image_ref={ref}\n")
        env["CRANE_RESULT"] = "other-registry/backend@sha256:" + "1" * 64
        result = subprocess.run(["bash", script], env=env, capture_output=True, check=False)
        self.assertEqual(result.returncode, 1)
        self.assertIn(b"immutable preview image reference", result.stderr)
        self.assertEqual(output.read_text(), f"image_ref={ref}\n")


class ClaimedArtifactTest(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.image = b"opaque claimed image bytes"
        self.env = {
            "ARTIFACT_ID": "601",
            "GITHUB_RUN_ID": "91",
            "GITHUB_RUN_ATTEMPT": "1",
            "BUILD_GENERATION": "7",
            "PR_NUMBER": "45",
            "GIT_SHA": "b" * 40,
            "GITHUB_WORKFLOW_SHA": "a" * 40,
            "IMAGE_TAR_DIGEST": sha256(self.image),
            "GH_TOKEN": "stub-github-token",
            "RUNNER_TEMP": temporary.name,
        }

    def provider(self, **metadata):
        return GitHubArtifact(self.env, self.image, **{"name": claimed_name(self.env), **metadata})

    def test_downloads_the_claimed_generation_from_the_first_attempt(self):
        provider = self.provider()
        image = Path(download_claimed_image(self.env, provider))
        self.assertTrue(provider.downloaded)
        self.assertEqual(image.read_bytes(), self.image)
        self.assertEqual(list(image.parent.iterdir()), [image])
        self.env["BUILD_GENERATION"] = "9" * 20
        image = Path(download_claimed_image(self.env, self.provider()))
        self.assertEqual(image.read_bytes(), self.image)

    def test_refuses_invalid_controller_inputs_before_any_request(self):
        for key, value in (
            ("GITHUB_RUN_ATTEMPT", "2"), ("BUILD_GENERATION", "0"), ("BUILD_GENERATION", "07"),
            ("BUILD_GENERATION", "1" * 21), ("BUILD_GENERATION", "-1"), ("BUILD_GENERATION", "1\n"),
            ("BUILD_GENERATION", ""), ("BUILD_GENERATION", None), ("PR_NUMBER", "45/../1"),
            ("GIT_SHA", "B" * 40), ("GITHUB_WORKFLOW_SHA", None), ("GITHUB_RUN_ID", "0"),
        ):
            with self.subTest(key=key, value=value):
                provider = self.provider()
                provider.open = lambda *args, **kwargs: self.fail("no request before validation")
                env = dict(self.env)
                if value is None:
                    del env[key]
                else:
                    env[key] = value
                with self.assertRaisesRegex(InvalidArtifact, "Invalid|first attempt"):
                    download_claimed_image(env, provider)

    def test_refuses_artifacts_of_another_pr_attempt_generation_or_the_pilot(self):
        pilot = f"workspace-backend-pr-{self.env['PR_NUMBER']}-{self.env['GIT_SHA']}-{self.env['GITHUB_RUN_ATTEMPT']}"
        for name in (
            pilot,
            claimed_name({**self.env, "PR_NUMBER": "46"}),
            claimed_name({**self.env, "GIT_SHA": "c" * 40}),
            claimed_name({**self.env, "GITHUB_RUN_ATTEMPT": "2"}),
            claimed_name({**self.env, "BUILD_GENERATION": "6"}),
            claimed_name({**self.env, "BUILD_GENERATION": "8"}),
            claimed_name(self.env) + "-1",
        ):
            with self.subTest(name=name):
                provider = self.provider(name=name)
                with self.assertRaisesRegex(InvalidArtifact, "run and attempt"):
                    download_claimed_image(self.env, provider)
                self.assertFalse(provider.downloaded)

    def test_refuses_another_run_workflow_or_repository(self):
        for change in (
            {"id": 92}, {"head_sha": "c" * 40}, {"head_branch": "candidate"},
            {"repository_id": 1}, {"head_repository_id": 1},
        ):
            with self.subTest(change=change):
                provider = self.provider()
                provider.metadata["workflow_run"].update(change)
                with self.assertRaisesRegex(InvalidArtifact, "run and attempt"):
                    download_claimed_image(self.env, provider)
                self.assertFalse(provider.downloaded)

    def test_pilot_refuses_a_claimed_artifact(self):
        provider = self.provider()
        with self.assertRaisesRegex(InvalidArtifact, "run and attempt"):
            download_image(self.env, provider)
        self.assertFalse(provider.downloaded)

    def test_refuses_digest_mismatches(self):
        provider = self.provider(digest="sha256:" + "0" * 64)
        with self.assertRaisesRegex(InvalidArtifact, "run and attempt"):
            download_claimed_image(self.env, provider)
        self.assertFalse(provider.downloaded)
        provider = self.provider()
        provider.zip = provider.zip[:-1] + b"!"
        with self.assertRaisesRegex(InvalidArtifact, "digest differs"):
            download_claimed_image(self.env, provider)
        provider = self.provider()
        self.env["IMAGE_TAR_DIGEST"] = "0" * 64
        with self.assertRaisesRegex(InvalidArtifact, "digest differs"):
            download_claimed_image(self.env, provider)


class ClaimedCliTest(unittest.TestCase):
    """The `claimed <directory>` CLI that artifact-stage.mjs runs."""

    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(os.path.realpath(temporary.name))
        self.directory = self.root / "stage"
        self.directory.mkdir(mode=0o700)
        self.image = b"opaque staged image bytes"
        self.env = {
            "ARTIFACT_ID": "701", "GITHUB_RUN_ID": "93", "GITHUB_RUN_ATTEMPT": "1", "BUILD_GENERATION": "12",
            "PR_NUMBER": "45", "GIT_SHA": "b" * 40, "GITHUB_WORKFLOW_SHA": "a" * 40,
            "IMAGE_TAR_DIGEST": sha256(self.image), "GH_TOKEN": "stub-github-token",
        }

    def provider(self):
        provider = GitHubArtifact(self.env, self.image, name=claimed_name(self.env))
        self.assertEqual(sorted(self.env), sorted(CLAIMED_INPUTS))
        return provider

    def stdin(self, inputs=None):
        return io.BytesIO(json.dumps(self.env if inputs is None else inputs).encode())

    def test_stages_only_image_tar_in_the_given_directory(self):
        provider = self.provider()
        stage_claimed(["claimed", str(self.directory)], self.stdin(), provider)
        self.assertTrue(provider.downloaded)
        self.assertEqual(list(self.directory.iterdir()), [self.directory / "image.tar"])
        self.assertEqual((self.directory / "image.tar").read_bytes(), self.image)
        self.assertEqual(sorted(self.root.iterdir()), [self.directory])

    def test_refuses_invalid_arguments_directories_and_inputs_before_any_request(self):
        provider = self.provider()
        provider.open = lambda *args, **kwargs: self.fail("no request before validation")
        (self.root / "used").mkdir()
        (self.root / "used" / "image.tar").write_bytes(b"stale")
        (self.root / "link").symlink_to(self.directory)
        for argv in (
            [], ["claimed"], ["pilot", str(self.directory)], ["claimed", "stage"],
            ["claimed", str(self.root / "used")], ["claimed", str(self.root / "link")],
            ["claimed", str(self.root / "missing")], ["claimed", str(self.directory), "extra"],
        ):
            with self.subTest(argv=argv):
                with self.assertRaises((InvalidArtifact, OSError)):
                    stage_claimed(argv, self.stdin(), provider)
        for inputs in (
            {**self.env, "RUNNER_TEMP": str(self.root)},
            {key: value for key, value in self.env.items() if key != "BUILD_GENERATION"},
            {**self.env, "ARTIFACT_ID": 701},
            {**self.env, "GH_TOKEN": "token with spaces"},
            {**self.env, "GITHUB_RUN_ATTEMPT": "2"},
            [self.env],
        ):
            with self.subTest(inputs=inputs):
                with self.assertRaises(InvalidArtifact):
                    stage_claimed(["claimed", str(self.directory)], self.stdin(inputs), provider)
        with self.assertRaises(InvalidArtifact):
            stage_claimed(["claimed", str(self.directory)], io.BytesIO(b" " * (16 * 1024 + 1)), provider)
        self.assertEqual(list(self.directory.iterdir()), [])

    def test_cli_reports_only_fixed_messages_without_a_request(self):
        self.provider()
        script = Path(__file__).with_name("artifact.py")
        inputs = json.dumps({**self.env, "GITHUB_RUN_ATTEMPT": "2"}).encode()
        result = subprocess.run(
            ["/usr/bin/python3", "-I", "-B", str(script), "claimed", str(self.directory)],
            input=inputs, env={}, capture_output=True, check=False, timeout=30,
        )
        self.assertEqual(result.returncode, 1)
        self.assertEqual(result.stdout, b"")
        self.assertEqual(result.stderr.count(b"\n"), 1)
        self.assertRegex(result.stderr, b"first attempt")
        self.assertNotIn(b"stub-github-token", result.stderr)
        self.assertEqual(list(self.directory.iterdir()), [])

    def test_pilot_cli_still_reads_its_environment(self):
        script = Path(__file__).with_name("artifact.py")
        result = subprocess.run(
            ["/usr/bin/python3", "-I", "-B", str(script)],
            env={**self.env, "GITHUB_RUN_ATTEMPT": "x", "RUNNER_TEMP": str(self.root)},
            capture_output=True, check=False, timeout=30,
        )
        self.assertEqual(result.returncode, 1)
        self.assertRegex(result.stderr, b"run identity")


if __name__ == "__main__":
    unittest.main()
