"""torrent_tombstones — удалённые раздачи не возвращаются после рестарта.

Revision ID: 0020
Revises: 0019
Create Date: 2026-12-07
"""

from typing import Sequence, Union

import sqlalchemy as sa
from alembic import op

revision: str = "0020"
down_revision: Union[str, None] = "0019"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.create_table(
        "torrent_tombstones",
        sa.Column("id", sa.Integer(), primary_key=True, autoincrement=False),
        sa.Column("info_hash", sa.String(length=64), nullable=True),
        sa.Column("engine_id", sa.String(length=32), nullable=False, server_default=""),
        sa.Column(
            "deleted_at",
            sa.DateTime(timezone=True),
            server_default=sa.func.now(),
            nullable=False,
        ),
    )
    op.create_index("ix_torrent_tombstones_info_hash", "torrent_tombstones", ["info_hash"])


def downgrade() -> None:
    op.drop_index("ix_torrent_tombstones_info_hash", table_name="torrent_tombstones")
    op.drop_table("torrent_tombstones")
