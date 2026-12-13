#!/usr/bin/env python3
"""Compute a file's BitTorrent v2 pieces root (BEP 52) with nothing but the standard library.

    python3 scripts/pieces-root.py <file>

Prints the SHA-256 pieces root a hybrid listing records as files[i].torrent.piecesRoot. It depends
on the file's bytes alone: 16 KiB blocks, SHA-256 leaves, missing leaves are 32 zero bytes.
"""
import hashlib
import sys

BLOCK = 16 * 1024


def pieces_root(path: str) -> str:
    leaves = []
    with open(path, "rb") as f:
        while True:
            block = f.read(BLOCK)
            if not block:
                break
            leaves.append(hashlib.sha256(block).digest())
    if not leaves:
        raise SystemExit("an empty file has no pieces root")
    width = 1
    while width < len(leaves):
        width *= 2
    pad = bytes(32)
    row = leaves
    while width > 1:
        nxt = []
        for i in range(0, len(row), 2):
            right = row[i + 1] if i + 1 < len(row) else pad
            nxt.append(hashlib.sha256(row[i] + right).digest())
        row = nxt
        pad = hashlib.sha256(pad + pad).digest()
        width //= 2
    return row[0].hex()


if __name__ == "__main__":
    if len(sys.argv) != 2:
        raise SystemExit(__doc__)
    print(pieces_root(sys.argv[1]))
