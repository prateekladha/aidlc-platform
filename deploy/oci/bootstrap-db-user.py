"""Create (or reset) aidlc's own schema user in the shared Autonomous Database.

aidlc does not own an ADB: it uses the AIDLC_APP schema in the shared dt-selfcare-adb, next to
rockstar-radar's ROCKSTAR_APP. Run this once (for example as a one-off Job inside the cluster, which is
on the ADB's VCN allow-list) with:

    TARGET_DSN             the ADB's TLS (LOW) connect string
    TARGET_ADMIN_PASSWORD  the ADB ADMIN password (from the vault; never commit or print it)
    NEW_PASSWORD           the password for AIDLC_APP (also stored as ORACLE_PASSWORD in aidlc-vault)

It only creates the user and its grants. The app creates its tables and indexes on start (store.init()).
"""
import os

import oracledb

USER = "AIDLC_APP"
env = os.environ
pw = env["NEW_PASSWORD"].replace('"', "")
with oracledb.connect(user="ADMIN", password=env["TARGET_ADMIN_PASSWORD"], dsn=env["TARGET_DSN"]) as adm:
    c = adm.cursor()
    c.execute("select count(*) from dba_users where username = :u", u=USER)
    if c.fetchone()[0]:
        c.execute(f'alter user {USER} identified by "{pw}" account unlock')
        print(f"{USER} existed: password reset")
    else:
        c.execute(f'create user {USER} identified by "{pw}"')
        print(f"{USER} created")
    c.execute(f"grant create session, create table to {USER}")
    c.execute(f"alter user {USER} quota unlimited on DATA")
with oracledb.connect(user=USER, password=pw, dsn=env["TARGET_DSN"]) as app:
    print("login as", app.username, "OK")
