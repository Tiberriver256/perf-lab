"""Module entrypoint for `python3 -m perf_lab_rust`."""

from .cli import main

if __name__ == "__main__":
    raise SystemExit(main())
