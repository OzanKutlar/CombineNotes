"""CombineNotes command-line entry point (100% offline, zero sockets)."""
import argparse
import sys

INTERRUPT_EXIT_CODE = 130


def build_parser():
    parser = argparse.ArgumentParser(
        description='CombineNotes: completely offline Obsidian-style Markdown editor & viewer'
    )
    parser.add_argument(
        'vault',
        nargs='?',
        default=None,
        help='Optional path to a local Markdown vault folder',
    )
    parser.add_argument(
        '-v',
        '--verbose',
        action='store_true',
        help='Log page console messages and any blocked offline requests',
    )
    return parser


def main(argv=None):
    args = build_parser().parse_args(argv)
    try:
        from src.notes.app import run_notes
    except ImportError as exc:
        print(
            f'CombineNotes could not load PySide6 ({exc}).\n'
            'Install it once with: pip install -r requirements.txt',
            file=sys.stderr,
        )
        return 1
    try:
        return run_notes(vault_path=args.vault, verbose=args.verbose)
    except KeyboardInterrupt:
        return INTERRUPT_EXIT_CODE


if __name__ == '__main__':
    sys.exit(main())
