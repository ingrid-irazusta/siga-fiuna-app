"""Opt-in integration tests in an owned, disposable PostgreSQL container.

No DSN, .env, host port, bind mount or production credentials are accepted.
Requires Docker and an ALREADY AVAILABLE postgres:17 image. Never pulls an image.
Run: python tests/academic-independent-connections.py --run-local
"""
import argparse
import json
from pathlib import Path
import queue
import subprocess
import threading
import time
import uuid

ROOT = Path(__file__).resolve().parents[1]
USER = "10000000-0000-0000-0000-000000000001"
LABEL = "siga.synthetic.academic-concurrency"


def ident(n):
    return f"20000000-0000-0000-0000-{n:012d}"


def literal(value):
    return "'" + json.dumps(value, ensure_ascii=True).replace("'", "''") + "'::jsonb"


def request(changes):
    return {"request_id": str(uuid.uuid4()), "changes": changes}


def course(n, name):
    return {"kind": "course", "id": ident(n), "expected": None,
            "data": {"materia": name, "semestre": "2", "firma": None, "tipos": []}}


def save(payload):
    return "select public.save_academic_changes_v1(" + literal(payload) + ");\n"


def auth():
    return f"set local request.jwt.claim.sub='{USER}'; set local role authenticated;\n"


class Session:
    def __init__(self, suite, name):
        self.name = name
        self.events = queue.Queue()
        self.lines = []
        self.errors = []
        self.proc = subprocess.Popen(suite.psql(name), stdin=subprocess.PIPE,
                                     stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                     text=True, encoding="utf-8")
        suite.sessions.append(self)
        def collect(stream, target, notify=False):
            for line in stream:
                target.append(line)
                if notify:
                    self.events.put(line.strip())
        self.out = threading.Thread(target=collect, args=(self.proc.stdout, self.lines, True), daemon=True)
        self.err = threading.Thread(target=collect, args=(self.proc.stderr, self.errors), daemon=True)
        self.out.start()
        self.err.start()
        self.send("begin;\n" + auth() + "select 'PID:'||pg_backend_pid();\n\\echo READY\n")
        self.marker("READY")
        self.pid = int(next(line.strip()[4:] for line in self.lines if line.startswith("PID:")))

    def send(self, sql):
        self.proc.stdin.write(sql)
        self.proc.stdin.flush()

    def marker(self, value):
        deadline = time.monotonic() + 30
        while time.monotonic() < deadline:
            try:
                if self.events.get(timeout=0.2) == value:
                    return
            except queue.Empty:
                if self.proc.poll() is not None:
                    raise AssertionError("Session ended before barrier: " + "".join(self.errors))
        raise AssertionError("Barrier timed out: " + value)

    def wait(self):
        status = self.proc.wait(timeout=30)
        self.out.join(timeout=2)
        self.err.join(timeout=2)
        self.proc.stdin.close()
        return status


class Suite:
    def __init__(self):
        self.container = None
        self.name = "siga-academic-test-" + uuid.uuid4().hex[:12]
        self.sessions = []
        self.count = 0

    @staticmethod
    def docker(*args, **kwargs):
        return subprocess.run(["docker", *args], text=True, encoding="utf-8",
                              capture_output=True, timeout=60, **kwargs)

    def psql(self, app="diagnostic"):
        assert self.container
        return ["docker", "exec", "-e", "PGAPPNAME=" + app, "-i", self.container,
                "psql", "-X", "-qAt", "-v", "ON_ERROR_STOP=1", "-U", "postgres", "-d", "postgres"]

    def sql(self, sql, success=True):
        result = subprocess.run(self.psql(), input=sql, text=True, encoding="utf-8",
                                capture_output=True, timeout=40)
        if success and result.returncode:
            raise AssertionError(result.stderr)
        return result

    def scalar(self, sql):
        return self.sql(sql).stdout.strip()

    def overlap(self, first, second, expected_error=None, rollback=False, disconnect=False):
        a, b = Session(self, "writer_a"), Session(self, "writer_b")
        assert a.pid != b.pid, "Must use independent PostgreSQL backends"
        a.send(save(first) + "\\echo LOCK_HELD\n")
        a.marker("LOCK_HELD")
        b.send(save(second) + "commit;\n\\q\n")
        # Do not infer concurrency from timing: prove B is waiting on A's lock.
        deadline = time.monotonic() + 15
        waiting = False
        while time.monotonic() < deadline:
            waiting = self.scalar(f"select exists(select 1 from pg_stat_activity where pid={b.pid} and wait_event_type='Lock' and wait_event='advisory');") == "t"
            if waiting:
                break
            if b.proc.poll() is not None:
                raise AssertionError("Second writer did not wait: " + "".join(b.errors))
            time.sleep(0.05)
        assert waiting, "Independent writer never reached the advisory lock"
        if disconnect:
            assert self.scalar(f"select pg_terminate_backend({a.pid});") == "t"
            a.send("select 1;\n\\q\n")
            a.wait()  # terminating the backend must roll back A, not preserve its write
        else:
            a.send(("rollback;" if rollback else "commit;") + "\n\\q\n")
            assert a.wait() == 0, "".join(a.errors)
        status = b.wait()
        if expected_error:
            assert status != 0 and expected_error in "".join(b.errors), "".join(b.errors)
        else:
            assert status == 0, "".join(b.errors)
        self.count += 1

    def start(self):
        image = self.docker("image", "inspect", "postgres:17")
        if image.returncode:
            raise RuntimeError("postgres:17 is not available locally. Obtain it separately after authorization; no image was pulled.")
        run = self.docker("run", "--pull=never", "--detach", "--rm", "--network", "none",
                          "--tmpfs", "/var/lib/postgresql/data:rw", "--label", LABEL + "=true",
                          "--name", self.name, "-e", "POSTGRES_HOST_AUTH_METHOD=trust", "postgres:17")
        if run.returncode:
            raise RuntimeError(run.stderr)
        self.container = run.stdout.strip()
        for _ in range(60):
            # The image briefly starts a temporary server during initialization.
            # Wait for the final postgres PID 1, not just an accepting socket.
            primary = self.docker("exec", self.container, "cat", "/proc/1/comm")
            result = self.docker("exec", self.container, "pg_isready", "-U", "postgres")
            if primary.stdout.strip() == "postgres" and result.returncode == 0:
                return
            time.sleep(0.5)
        raise RuntimeError("Local PostgreSQL did not start")

    def setup(self):
        self.sql("""
          create role anon; create role authenticated; create schema auth;
          create function auth.uid() returns uuid language sql as $$select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid$$;
          grant usage on schema auth to authenticated; grant execute on function auth.uid() to authenticated;
          create table student_courses(id uuid primary key,user_id uuid not null,materia text,semestre text,firma text,tipos text[],extra jsonb);
          create table student_processes(id uuid primary key,user_id uuid not null,materia text,process_data jsonb,updated_at timestamptz,extra jsonb);
          create table student_classes(id uuid primary key,user_id uuid not null,materia text,tipo text,seccion text,day_id integer,inicio time,fin time,prof text);
          create function configure_new_cycle(jsonb,jsonb,text,text,boolean,boolean) returns void language sql as $$select$$;
          grant insert,update,delete on student_courses,student_processes,student_classes to authenticated;
        """)
        self.sql(f"insert into student_courses values('{ident(1)}','{USER}','Fisica','2',null,'{{}}', '{{\"preserve\":true}}');")
        self.legacy = {"id": "fisica|2", "nombre": "Fisica", "semestre": 2, "withLab": False,
                       "rows": [{"rid": "p1", "label": "Parcial", "peso": 40, "min": 50, "pct": 70}], "unknown": {"keep": True}}
        self.sql(f"insert into student_processes values('{ident(10)}','{USER}','fisica',{literal(self.legacy)},now(),'{{\"keep\":true}}');")
        for n in range(8):
            owner = f"30000000-0000-0000-0000-{n+1:012d}"
            for j in range(2):
                self.sql(f"insert into student_courses values('{ident(100+n*2+j)}','{owner}','Duplicada','1',null,'{{}}',null);")
        self.duplicates = self.scalar("select jsonb_agg(to_jsonb(c) order by id) from student_courses c where materia='Duplicada';")
        for file in ["01_safe_persistence.sql", "02_legacy_write_cutoff.sql"]:
            self.sql((ROOT / "supabase" / "academic-review" / file).read_text(encoding="utf-8"))
        # SYNTHETIC CONTAINER ONLY: no activation script for Supabase is provided.
        self.sql("update siga_academic_private.control set writes_enabled=true;")

    def run(self):
        self.overlap(request([course(2, "Nueva")]), request([course(3, " NUEVA ")]), "duplicada")
        assert self.scalar("select count(*) from student_courses where lower(btrim(materia))='nueva';") == "1"
        before = json.loads(self.scalar(f"select to_jsonb(p) from student_processes p where id='{ident(10)}';"))
        def edit(pct):
            data = json.loads(json.dumps(before["process_data"]))
            data["rows"][0]["pct"] = pct
            return request([{"kind": "process", "id": ident(10), "expected": before, "data": data}])
        self.overlap(edit(80), edit(90), "Conflicto")
        assert self.scalar("select process_data->'rows'->0->>'pct' from student_processes;") == "80"
        retry = request([course(4, "Reintento")])
        self.overlap(retry, retry)
        assert self.scalar(f"select count(*) from siga_academic_private.history where request_id='{retry['request_id']}';") == "1"
        self.overlap(request([course(5, "Rollback")]), request([course(6, "Rollback")]), rollback=True)
        assert self.scalar(f"select count(*) from student_courses where id='{ident(5)}';") == "0"
        self.overlap(request([course(7, "Desconexion")]), request([course(8, "Desconexion")]), disconnect=True)
        assert self.scalar(f"select count(*) from student_courses where id='{ident(7)}';") == "0"
        data = {"materia": "Fisica", "tipo": "T", "seccion": "A", "day_id": 1, "inicio": "08:00", "fin": "09:00", "prof": None}
        self.overlap(request([{"kind": "class", "id": ident(20), "expected": None, "data": data}]),
                     request([{"kind": "class", "id": ident(21), "expected": None, "data": data}]))
        assert self.scalar("select count(*) from student_classes;") == "1"
        assert self.scalar("select jsonb_agg(to_jsonb(c) order by id) from student_courses c where materia='Duplicada';") == self.duplicates
        assert self.scalar("select process_data->>'id' from student_processes;") == "fisica|2"
        assert self.scalar("select process_data->'unknown'->>'keep' from student_processes;") == "true"
        # Demonstrate why the old cutoff is NOT safe to deploy with old Horario.
        legacy_write = self.sql("begin;" + auth() + "delete from student_classes; rollback;", success=False)
        assert legacy_write.returncode != 0 and "permission denied" in legacy_write.stderr
        print(f"PASS: {self.count} independent-backend scenarios; confirmed blocking, no duplicate inserts, original duplicates preserved.")
        print("This validates the existing candidate protocol, NOT the unimplemented retirement/cycle contracts or a live Supabase deployment.")

    def close(self):
        for session in self.sessions:
            if session.proc.poll() is None:
                session.proc.kill()
        if self.container:
            inspect = self.docker("inspect", self.container)
            if inspect.returncode == 0:
                obj = json.loads(inspect.stdout)[0]
                if obj["Config"].get("Labels", {}).get(LABEL) != "true" or obj["Name"] != "/" + self.name:
                    raise RuntimeError("Ownership check failed; container was NOT removed")
                result = self.docker("rm", "--force", self.container)
                if result.returncode:
                    raise RuntimeError(result.stderr)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--run-local", action="store_true", help="Create an isolated ephemeral container; never connect to an existing DB")
    args = parser.parse_args()
    if not args.run_local:
        parser.error("Explicit --run-local is required. No database was contacted.")
    suite = Suite()
    try:
        suite.start()
        suite.setup()
        suite.run()
    finally:
        suite.close()
