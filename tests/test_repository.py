import pytest
from seeding_db.models import Base, TorrentStatus
from seeding_db.repository import TorrentRepository
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine


@pytest.fixture
async def db_session():
    engine = create_async_engine("sqlite+aiosqlite:///:memory:")
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)
    factory = async_sessionmaker(engine, class_=AsyncSession, expire_on_commit=False)
    async with factory() as session:
        yield session
        await session.commit()
    await engine.dispose()


@pytest.mark.asyncio
async def test_repository_create_and_list(db_session: AsyncSession):
    repo = TorrentRepository(db_session)
    row = await repo.create(
        display_name="Test",
        save_path="/data/x",
        magnet_uri="magnet:?xt=urn:btih:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    )
    assert row.id >= 1
    assert row.status == TorrentStatus.queued.value
    rows = await repo.list_all()
    assert len(rows) == 1
    assert rows[0].display_name == "Test"


@pytest.mark.asyncio
async def test_repository_update_status(db_session: AsyncSession):
    repo = TorrentRepository(db_session)
    row = await repo.create(display_name="a", save_path="/p", magnet_uri="magnet:?xt=urn:btih:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb")
    updated = await repo.update_status(row.id, TorrentStatus.paused.value)
    assert updated is not None
    assert updated.status == TorrentStatus.paused.value


@pytest.mark.asyncio
async def test_repository_list_for_engine_restore(db_session: AsyncSession):
    repo = TorrentRepository(db_session)
    m = "magnet:?xt=urn:btih:cccccccccccccccccccccccccccccccccccccccc"
    await repo.create(display_name="q", save_path="/d", magnet_uri=m, status=TorrentStatus.queued.value)
    d = await repo.create(display_name="d", save_path="/d", magnet_uri=m, status=TorrentStatus.downloading.value)
    p = await repo.create(display_name="p", save_path="/d", magnet_uri=m, status=TorrentStatus.paused.value)
    c = await repo.create(display_name="c", save_path="/d", magnet_uri=m, status=TorrentStatus.checking.value)
    await db_session.commit()
    got = await repo.list_for_engine_restore()
    assert {r.id for r in got} == {d.id, p.id, c.id}


@pytest.mark.asyncio
async def test_list_page_sorts_by_engine(db_session: AsyncSession):
    repo = TorrentRepository(db_session)
    for name, engine, digest in (
        ("on-c", "c1", "c" * 40),
        ("on-b", "b2", "b" * 40),
        ("on-a", "a1", "a" * 40),
        ("on-a2", "a2", "d" * 40),
    ):
        await repo.create(
            display_name=name,
            save_path="/p",
            magnet_uri=f"magnet:?xt=urn:btih:{digest}",
            engine_id=engine,
        )
    await db_session.commit()
    rows, total = await repo.list_page(sort="engine")
    assert total == 4
    assert [row.engine_id for row in rows] == ["a1", "a2", "b2", "c1"]


@pytest.mark.asyncio
async def test_list_page_and_facets_migrating_state(db_session: AsyncSession):
    repo = TorrentRepository(db_session)
    seeding = await repo.create(
        display_name="live",
        save_path="/p",
        magnet_uri="magnet:?xt=urn:btih:eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee",
        status=TorrentStatus.seeding.value,
    )
    moving = await repo.create(
        display_name="move",
        save_path="/p",
        magnet_uri="magnet:?xt=urn:btih:ffffffffffffffffffffffffffffffffffffffff",
        status=TorrentStatus.migrating.value,
    )
    await db_session.commit()

    rows, total = await repo.list_page(state="migrating")
    assert total == 1
    assert [row.id for row in rows] == [moving.id]
    assert seeding.id not in {row.id for row in rows}

    facets = await repo.facets()
    assert facets["states"]["migrating"] == 1
    assert facets["statuses"].get(TorrentStatus.migrating.value) == 1


@pytest.mark.asyncio
async def test_incomplete_filter_skips_file_check(db_session: AsyncSession):
    repo = TorrentRepository(db_session)
    checking = await repo.create(
        display_name="hash",
        save_path="/p",
        magnet_uri="magnet:?xt=urn:btih:1111111111111111111111111111111111111111",
        status=TorrentStatus.checking.value,
    )
    checking.progress = 0.02
    partial = await repo.create(
        display_name="partial",
        save_path="/p",
        magnet_uri="magnet:?xt=urn:btih:2222222222222222222222222222222222222222",
        status=TorrentStatus.downloading.value,
    )
    partial.progress = 0.5
    await db_session.commit()

    rows, total = await repo.list_page(state="incomplete")
    assert total == 1
    assert [row.id for row in rows] == [partial.id]
    assert (await repo.facets())["states"]["incomplete"] == 1

    waiting = await repo.create(
        display_name="wait",
        save_path="/p",
        magnet_uri="magnet:?xt=urn:btih:3333333333333333333333333333333333333333",
        status=TorrentStatus.check_queued.value,
    )
    await db_session.commit()
    both, both_total = await repo.list_page(status=TorrentStatus.checking.value)
    assert both_total == 1
    assert [row.id for row in both] == [checking.id]
    only, only_total = await repo.list_page(status=TorrentStatus.check_queued.value)
    assert only_total == 1
    assert [row.id for row in only] == [waiting.id]

    moving = await repo.create(
        display_name="move-wait",
        save_path="/p",
        magnet_uri="magnet:?xt=urn:btih:4444444444444444444444444444444444444444",
        status=TorrentStatus.migrate_queued.value,
    )
    await db_session.commit()
    queued, queued_total = await repo.list_page(status="disk_queued")
    assert queued_total == 2
    assert {row.id for row in queued} == {waiting.id, moving.id}


@pytest.mark.asyncio
async def test_repository_delete(db_session: AsyncSession):
    repo = TorrentRepository(db_session)
    row = await repo.create(
        display_name="x",
        save_path="/p",
        magnet_uri="magnet:?xt=urn:btih:dddddddddddddddddddddddddddddddddddddddd",
    )
    await db_session.commit()
    assert await repo.delete(row.id) is True
    assert await repo.get_by_id(row.id) is None
    assert await repo.delete(row.id) is False


@pytest.mark.asyncio
async def test_list_page_sorts_by_label_status_and_seeds(db_session: AsyncSession):
    repo = TorrentRepository(db_session)
    paused = await repo.create(
        display_name="paused",
        save_path="/p",
        magnet_uri="magnet:?xt=urn:btih:" + "a" * 40,
        label="Beta",
        status=TorrentStatus.paused.value,
    )
    seeding = await repo.create(
        display_name="seeding",
        save_path="/p",
        magnet_uri="magnet:?xt=urn:btih:" + "b" * 40,
        label="alpha",
        status=TorrentStatus.seeding.value,
    )
    downloading = await repo.create(
        display_name="downloading",
        save_path="/p",
        magnet_uri="magnet:?xt=urn:btih:" + "c" * 40,
        label="",
        status=TorrentStatus.downloading.value,
    )
    paused.seeds = 1
    seeding.seeds = 10
    downloading.seeds = None
    await db_session.commit()

    by_label, total = await repo.list_page(sort="label")
    assert total == 3
    assert [row.display_name for row in by_label] == ["seeding", "paused", "downloading"]

    by_status, _ = await repo.list_page(sort="status")
    assert [row.status for row in by_status] == [
        TorrentStatus.downloading.value,
        TorrentStatus.paused.value,
        TorrentStatus.seeding.value,
    ]

    by_seeds, _ = await repo.list_page(sort="seeds")
    assert [row.display_name for row in by_seeds] == ["seeding", "paused", "downloading"]
