# SPDX-License-Identifier: Apache-2.0
"""The host's side of the prototype: loads the memory image and turns a prompt into text. The host only converts between text and
tokens; the model runs on the board.

usage: tang.py PORT load IMAGE_DIR
       tang.py PORT generate IMAGE_DIR [--tokenizer FILE] [--limit N] [--clock MHZ] PROMPT
       tang.py PORT status

IMAGE_DIR holds image.bin and image.json (program/image.py). PORT is the serial device, or "sim:COMMAND" to talk to a program over
its standard input and output, such as the simulated board (sim/board.cpp). `load` is needed once after power-up. The protocol is
described in rtl/tang_board.sv."""
import argparse
import json
import os
import shlex
import struct
import subprocess
import sys
import time

BLOCK = 2048                                             # vectors per store command: a transfer error costs one block
RETRIES = 3


class Pipe:
    """A program that takes the place of the board."""

    def __init__(self, command):
        self.process = subprocess.Popen(shlex.split(command), stdin=subprocess.PIPE, stdout=subprocess.PIPE)

    def write(self, data):
        self.process.stdin.write(data)
        self.process.stdin.flush()

    def read(self, count):
        return self.process.stdout.read(count)


class Board:
    def __init__(self, port, baud):
        if port.startswith("sim:"):
            self.line = Pipe(port[4:])
        else:
            import serial
            self.line = serial.Serial(port, baud, timeout=30)
            self.line.reset_input_buffer()

    def receive(self, count):
        data = self.line.read(count)
        if len(data) != count:
            raise ConnectionError(f"the board sent {len(data)} of {count} bytes")
        return data

    def status(self):
        """(error bits, ready bits): bit g of the errors is queue group g; ready: 1 booted, 2 running, 4 memory."""
        self.line.write(b"S")
        answer = self.receive(3)
        if answer[:1] != b"S":
            raise ConnectionError(f"the board answered {answer!r} to a status request")
        return answer[1], answer[2]

    def store(self, address, data):
        """One block, checked by the checksum of what the board received."""
        self.line.write(b"W" + struct.pack("<II", address, len(data) // 32) + data)
        kind, got = struct.unpack("<cI", self.receive(5))
        return kind == b"K" and got == checksum(data)

    def fetch(self, address, count):
        self.line.write(b"R" + struct.pack("<II", address, count))
        return self.receive(32 * count)

    def load(self, data, first=0, report=lambda done: None):
        for at in range(0, len(data), 32 * BLOCK):
            block = data[at:at + 32 * BLOCK]
            for _ in range(RETRIES):
                if self.store(first + at // 32, block):
                    break
            else:
                raise ConnectionError(f"vector {first + at // 32} does not arrive intact")
            report((at + len(block)) / len(data))
        self.line.write(b"X")                            # what the board has set up from an earlier image is void

    def generate(self, header, prompt, limit):
        """Yields the tokens; returns (clocks, cycles)."""
        self.line.write(b"G" + struct.pack(f"<IHH{len(prompt)}H", header, len(prompt), limit, *prompt))
        while True:
            kind = self.receive(1)
            if kind == b"T":
                yield struct.unpack("<H", self.receive(2))[0]
            elif kind == b"D":
                numbers = self.receive(9)
                return int.from_bytes(numbers[:5], "little"), int.from_bytes(numbers[5:], "little")
            else:
                raise ConnectionError(f"the board answered {kind!r} instead of a token")


def checksum(data):
    s = 0
    for w in struct.unpack(f"<{len(data) // 4}I", data):
        s = ((s << 1 | s >> 31) + w) & 0xffffffff
    return s


def check(board):
    errors, ready = board.status()
    if errors:
        sys.exit(f"the board reports an error in queue groups {errors:07b}; load the image again")
    if not ready & 4:
        sys.exit("the board's memory is not ready")
    return ready


def generate(board, image, tokenizer, prompt, limit, clock, out=sys.stdout):
    tokens = tokenizer.encode(prompt).ids
    limit = min(limit, image["positions"] - len(tokens) + 1)
    if not tokens or limit < 1:
        sys.exit(f"the prompt has {len(tokens)} tokens; it takes 1 to {image['positions']}")
    print(prompt, end="", file=out, flush=True)
    shown, found, times = tokenizer.decode(tokens), [], []
    run = board.generate(image["header"], tokens, limit)
    while True:
        try:
            token = next(run)
        except StopIteration as end:
            clocks, cycles = end.value
            break
        times.append(time.monotonic())
        found.append(token)
        text = tokenizer.decode(tokens + found)
        if not text.endswith("\ufffd"):                  # part of a character: wait for the rest
            print(text[len(shown):], end="", file=out, flush=True)
            shown = text
    seconds = clocks / clock / 1e6
    steps = len(tokens) + len(found) - 1
    print(f"\n\n{len(tokens)} prompt and {len(found)} generated tokens in {clocks} clocks, {cycles} cycles: {seconds:.2f} s at {clock:g} MHz",
          file=sys.stderr)
    if len(times) > 1:
        print(f"{(len(times) - 1) / (times[-1] - times[0]):.1f} tokens per second after the first one, as seen here; {steps} positions",
              file=sys.stderr)
    return found


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("port")
    parser.add_argument("--baud", type=int, default=3000000)
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("status")
    load = commands.add_parser("load")
    load.add_argument("image")
    run = commands.add_parser("generate")
    run.add_argument("image")
    run.add_argument("--tokenizer", help="tokenizer.json of the model; default: in IMAGE_DIR")
    run.add_argument("--limit", type=int, default=100)
    run.add_argument("--clock", type=float, default=100.0, help="the core's clock in MHz, for the times shown")
    run.add_argument("prompt")
    args = parser.parse_args()
    board = Board(args.port, args.baud)
    if args.command == "status":
        errors, ready = board.status()
        print(f"errors {errors:07b}; memory {'ready' if ready & 4 else 'not ready'}, {'running' if ready & 2 else 'idle'}")
        return
    with open(os.path.join(args.image, "image.json")) as f:
        image = json.load(f)
    if args.command == "load":
        check(board)
        with open(os.path.join(args.image, "image.bin"), "rb") as f:
            data = f.read()
        start = time.monotonic()
        board.load(data, report=lambda done: print(f"\r{done:4.0%} after {time.monotonic() - start:.0f} s", end="", file=sys.stderr))
        print(file=sys.stderr)
        return
    from tokenizers import Tokenizer
    check(board)
    generate(board, image, Tokenizer.from_file(args.tokenizer or os.path.join(args.image, "tokenizer.json")), args.prompt, args.limit,
             args.clock)
    check(board)


if __name__ == "__main__":
    main()
