"""本机按安装平台串行保留构建号。失败的构建不复用号码。"""

from __future__ import annotations

import json
import re
import sqlite3
from pathlib import Path

from installation import LIMIT, next_build, version_tuple

SYSTEMS = ("windows", "linux", "android", "macos")
CHANNELS = ("preview", "stable")


def check_version(kind: str, version: str, tag: str):
    current, previous = version_tuple(version), version_tuple(tag.removeprefix("v"))
    if kind == "release":
        if current <= previous:
            raise ValueError("发版必须递增产品版本，不能复用已发行的标签")
    elif kind not in ("patch", "web") or current != previous:
        raise ValueError("补丁必须保持当前已发布产品版本")


def open_ledger(home: Path):
    home.mkdir(parents=True, exist_ok=True, mode=0o700)
    db = sqlite3.connect(home / "delivery.sqlite3", isolation_level=None)
    db.row_factory = sqlite3.Row
    db.execute("""create table if not exists delivery (
        id integer primary key, os text not null, channel text not null, kind text not null,
        version text not null, build integer not null, revision integer not null,
        source text not null, notes text not null, state text not null default 'building',
        created text not null default current_timestamp, finished text, published text,
        hashes text, module_key text not null,
        unique(os, build, revision))""")
    # 既有记录按同平台、同渠道、同版本的有效登记顺序补号。保留原清单和安装序号。
    db.execute("begin immediate")
    try:
        if not db.execute("select 1 from pragma_table_info('delivery') where name='patch'").fetchone():
            db.execute("alter table delivery add column patch integer")
            db.execute("""with seq as (
                select id, row_number() over (partition by os,channel,version order by id) as n
                from delivery where kind!='release' and state!='failed')
                update delivery set patch=seq.n from seq where delivery.id=seq.id""")
        db.commit()
    except BaseException:
        db.rollback()
        db.close()
        raise
    return db


def reserve(
    db,
    *,
    system,
    channel,
    kind,
    version,
    source,
    notes,
    module_key,
    base=None,
    floor=0,
    reissue=None,
):
    if system not in SYSTEMS or channel not in CHANNELS or kind not in ("patch", "release", "web"):
        raise ValueError("不支持的更新目标")
    if not re.fullmatch("[0-9a-f]{40}", source):
        raise ValueError("提交编号无效")
    if reissue is not None:
        if kind != "patch" or type(reissue) is not int or notes is not None:
            raise ValueError("只有原生补丁可换号，且须沿用原说明")
    elif not notes or not notes.strip() or len(notes.encode()) > 16000:
        raise ValueError("更新说明无效")
    if (kind == "web") != (base is not None):
        raise ValueError("只有界面补丁需要指定已分发的原生构建号")
    version_tuple(version)
    if type(floor) is not int or floor < 0:
        raise ValueError("历史构建号下限无效")
    db.execute("begin immediate")
    try:
        if kind == "release" and channel == "stable":
            pending = db.execute(
                "select os,source from delivery where channel='stable' and kind='release' "
                "and version=? and state in ('building','verified','published')", (version,)
            )
            for entry in pending:
                if entry["source"] != source or entry["os"] == system:
                    raise ValueError("正式版本须使用同一提交，各平台只交付一次，请先核对已有登记")
        number = None
        if reissue is not None:
            current = db.execute(
                """select * from delivery where os=? and channel=? and state!='failed'
                order by id desc limit 1""",
                (system, channel),
            ).fetchone()
            if (
                not current
                or current["id"] != reissue
                or current["kind"] != "patch"
                or current["state"] != "published"
                or current["version"] != version
                or current["module_key"] != module_key
                or not current["patch"]
            ):
                raise ValueError("只能换号重签本渠道当前已分发且验签公钥相同的原生补丁")
            number, notes = current["patch"], current["notes"]
        if base is None:
            previous = db.execute("select max(build) from delivery where os=?", (system,)).fetchone()[0]
            # 首次转入版本号段时接续已分发的原生补丁批次，不把界面修订算作安装。
            batch = 0
            if kind == "patch":
                delivered = db.execute(
                    """select count(*) from (select distinct channel,patch from delivery
                    where os=? and version=? and kind='patch' and state='published')""",
                    (system, version),
                ).fetchone()[0]
                batch = delivered if reissue is not None else delivered + 1
            build, revision = next_build(version, max(previous or 0, floor), batch), 0
        else:
            parent = db.execute(
                """select build,module_key from delivery where os=? and channel=?
                and version=? and revision=0 and state='published' order by build desc limit 1""",
                (system, channel, version),
            ).fetchone()
            if not parent or base != parent["build"] or module_key != parent["module_key"]:
                raise ValueError("必须对应本渠道当前已分发的原生包和内置验签公钥")
            build = base
            revision = (
                1
                + db.execute(
                    "select max(revision) from delivery where os=? and build=?", (system, base)
                ).fetchone()[0]
            )
        if kind != "release" and reissue is None:
            number = db.execute(
                """select coalesce(max(patch), 0) + 1 from delivery
                where os=? and channel=? and version=?""",
                (system, channel, version),
            ).fetchone()[0]
            notes = f"{version} · 补丁 {number:02d}\n\n{notes}"
            if len(notes.encode()) > 16000:
                raise ValueError("含补丁标题的更新说明超出长度限制")
        if not (0 < build <= LIMIT and 0 <= revision <= LIMIT):
            raise ValueError("构建号或修订号超出范围")
        key = db.execute(
            """insert into delivery(os,channel,kind,version,build,revision,source,notes,module_key,patch)
            values(?,?,?,?,?,?,?,?,?,?)""",
            (
                system,
                channel,
                kind,
                version,
                build,
                revision,
                source,
                notes,
                module_key,
                number,
            ),
        ).lastrowid
        db.commit()
    except BaseException:
        db.rollback()
        raise
    return get(db, key)


def get(db, key):
    row = db.execute("select * from delivery where id=?", (key,)).fetchone()
    if not row:
        raise ValueError("构建记录不存在")
    return row


def finish(db, key, hashes):
    state = "verified" if hashes else "failed"
    result = db.execute(
        """update delivery set state=?, hashes=?, finished=current_timestamp,
        patch=case when ?='failed' then null else patch end
        where id=? and state='building' """,
        (state, json.dumps(hashes) if hashes else None, state, key),
    )
    if result.rowcount != 1:
        raise ValueError("构建已结束，不能重复登记")


def published(db, key):
    if (
        db.execute(
            """update delivery set state='published', published=current_timestamp
        where id=? and state='verified' """,
            (key,),
        ).rowcount
        != 1
    ):
        raise ValueError("只有已验证的构建可以标记为已分发")
