"""Migrate a legacy SQLite history. The source database is opened read-only."""
import argparse
from contextlib import closing

from paper_radar.store import Store


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("legacy", nargs="?", default="data/state.sqlite")
    args = parser.parse_args()
    with closing(Store(args.legacy)) as store:
        print(f"{store.data_dir}: {len(store.recent_pushed(None))} pushed, "
              f"{len(store.feedback_rows())} feedback, {len(store.runs())} runs")


if __name__ == "__main__":
    main()
