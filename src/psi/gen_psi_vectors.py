#!/usr/bin/env python3
"""Builds the PSI vector fixture for the frontend.

Independent (Python) implementation of the fog spec's section 4a/4b strings
(element, padding, psiSeed, byte-order sort, padding to 1576), used to build
the inputs for PSI_Cpp's tools/psi_vectors, whose JSON output is collected
into one fixture file.

Usage: python3 src/psi/gen_psi_vectors.py <PSI_Cpp build/psi_vectors> src/psi/psi_vectors.json
"""
import hashlib
import json
import subprocess
import sys
import tempfile

N_TRAVEL = 8
SIGHT_CELLS = 197
PADDED = N_TRAVEL * SIGHT_CELLS
WIDTH, HEIGHT = 80, 40

VISIT = 4242
SALTS = ["000102030405060708090a0b0c0d0e0f", "f0e1d2c3b4a5968778695a4b3c2d1e0f"]


def elem(visit, rnd, k, x, y):
    return f"rog-psi-elem-v1\n{visit}\n{rnd}\n{k}\n{x}\n{y}".encode()


def pad(visit, rnd, j):
    return f"rog-psi-pad-v1\n{visit}\n{rnd}\n{j}".encode()


def psi_seed(visit, rnd, i, salt_hex):
    pre = f"rog-psi-seed-v1\n{visit}\n{rnd}\n{i}\n{salt_hex}".encode()
    return hashlib.sha256(pre).hexdigest()


# Synthetic scenario (open field, no walls): the sight radius at sub-step k
# is 3 + (k % 6) for both duellists, so "sight" is symmetric.
def radius(k):
    return 3 + (k % 6)


def positions(rnd, p):
    if rnd == 7:
        return [(10 + k, 10) if p == 0 else (28 - k, 10) for k in range(1, N_TRAVEL + 1)]
    if rnd == 8:
        return [(5 + (k % 2), 30) if p == 0 else (70, 5 + k) for k in range(1, N_TRAVEL + 1)]
    raise ValueError(rnd)


def sight_real(rnd, p):
    out = []
    for k, (px, py) in enumerate(positions(rnd, p), start=1):
        r = radius(k)
        for x in range(WIDTH):
            for y in range(HEIGHT):
                if (x - px) ** 2 + (y - py) ** 2 <= r * r:
                    out.append(elem(VISIT, rnd, k, x, y))
    return out


def padded_sight(rnd, p):
    real = sight_real(rnd, p)
    assert len(real) <= PADDED
    full = real + [pad(VISIT, rnd, j) for j in range(PADDED - len(real))]
    return sorted(full)


def position_elems(rnd, p):
    return sorted(elem(VISIT, rnd, k, x, y) for k, (x, y) in enumerate(positions(rnd, p), start=1))


def run_tool(tool, header, bob, alice):
    lines = header + ["bob:"] + [e.hex() for e in bob] + ["alice:"] + [e.hex() for e in alice]
    with tempfile.NamedTemporaryFile("w", suffix=".txt", delete=False) as f:
        f.write("\n".join(lines) + "\n")
        path = f.name
    res = subprocess.run([tool, path], capture_output=True, text=True, check=True)
    return json.loads(res.stdout)


def main():
    tool, out_path = sys.argv[1], sys.argv[2]
    cases = {}

    seed_a_bob = bytes(range(32)).hex()
    seed_a_alice = bytes(range(32, 64)).hex()
    cases["small_dir0_match"] = run_tool(
        tool, [f"bob_seed: {seed_a_bob}", f"alice_seed: {seed_a_alice}", "dir: 0"],
        [b"apple", b"banana", b"cherry", b"date", b"elderberry"],
        [b"banana", b"fig", b"banana", b"elderberry"])
    cases["small_dir1_empty"] = run_tool(
        tool, ["seed: " + "ab" * 32, "dir: 1"],
        [b"x1", b"x2", b"x3"], [b"y1", b"y2"])
    cases["small_dir0_empty_bob"] = run_tool(
        tool, ["seed: " + "00" * 32, "dir: 0"], [], [b"lonely\nelement", b"another"])

    seeds = {rnd: [psi_seed(VISIT, rnd, i, SALTS[i]) for i in (0, 1)] for rnd in (7, 8)}
    for rnd in (7, 8):
        for d in (0, 1):
            alice_p = d          # dir d: participant d queries (Alice role)
            bob_p = 1 - d
            cases[f"round{rnd}_dir{d}"] = run_tool(
                tool,
                [f"bob_seed: {seeds[rnd][bob_p]}", f"alice_seed: {seeds[rnd][alice_p]}",
                 f"dir: {d}", "digest_over: 4096"],
                padded_sight(rnd, bob_p), position_elems(rnd, alice_p))

    for name, c in cases.items():
        assert c["blindedIndependentOfTags"] is True, name

    fixture = {
        "comment": ("PSI flight vectors from PSI_Cpp tools/psi_vectors (worktree branch "
                    "freeze-line-format off b7939f4). Fog inputs built by an independent "
                    "Python implementation of SPEC_psi_fog_duels section 4a/4b. "
                    "Bodies and element lists longer than digest_over are pinned by "
                    "SHA-256 (listDigest = SHA-256 over LE32(len(e)) || e)."),
        "scenario": {
            "visitId": VISIT,
            "salts": SALTS,
            "sightRadiusAtK": "3 + (k % 6), open 80x40 field, both duellists",
            "positions": {str(rnd): [positions(rnd, 0), positions(rnd, 1)] for rnd in (7, 8)},
            "realSightCounts": {str(rnd): [len(sight_real(rnd, 0)), len(sight_real(rnd, 1))]
                                for rnd in (7, 8)},
            "psiSeeds": {str(rnd): seeds[rnd] for rnd in (7, 8)},
            "elementExample": elem(VISIT, 7, 5, 12, 10).decode(),
            "paddingExample": pad(VISIT, 7, 0).decode(),
        },
        "cases": cases,
    }
    with open(out_path, "w") as f:
        json.dump(fixture, f, indent=1)
        f.write("\n")


if __name__ == "__main__":
    main()
