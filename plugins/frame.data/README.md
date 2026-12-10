# frame.data Plugin

ORM and database plugin for Clean Language. The language-level rules live in
the spec — this file only orients you:

- Syntax: `foundation/spec/framework/grammar/frame-data.ebnf`
- Semantics (DAT-* rules): `foundation/spec/framework/frame-data-semantics.md`
- Library reference with tested examples: `foundation/docs/libraries/data.md`

## Databases

frame.data supports **SQLite**, **PostgreSQL** and **MySQL 8.0+**. The
server picks the database from `DATABASE_URL` (or `clean-server --database`):

| Database | URL |
|---|---|
| SQLite | `sqlite:app.db`, `sqlite::memory:` |
| PostgreSQL | `postgres://user:pass@host/db`, `postgresql://...` |
| MySQL 8.0+ | `mysql://user:pass@host:3306/db` |

The plugin generates one SQL dialect (`$n` placeholders, `INSERT ...
RETURNING`, `CREATE INDEX IF NOT EXISTS`, `SERIAL` keys). On MySQL,
clean-server translates each statement before it runs (spec:
`foundation/spec/platform/HOST_BRIDGE.md` §Database, "SQL dialect"), so
entities, queries, pagination, transactions and migrations work unchanged.
On MySQL a `string` field that is the key or `unique` becomes
`VARCHAR(255)`, and an index on a `string` column keys its first 255
characters. MariaDB is not supported.

Run the frame.data tests on MySQL with
`FRAMEWORK_TEST_MYSQL_URL=mysql://user:pass@host:port
scripts/run-framework-tests.sh unit/plugins/data` (each test gets a fresh
database).

## Entities and data companions

```clean
// app/entities/Post.cln
class Post
	public:
		integer? id
		string title
		integer viewCount = 0
		integer authorId

// app/data/PostData.cln
data PostData:
	table "posts"                       // optional; default: snake_case plural
	fields:
		integer id primary generated
		string title required
		integer viewCount required
		integer authorId required
	indexes:
		(viewCount, title)
	relations:
		author: belongs_to User on authorId
	queries:
		list<Post> popular(integer minViews)
			return Post.find:
				where:
					viewCount >= minViews
```

`data PostData:` pairs with the entity `class Post` by name. It extends
`Post` with the methods `Database.save` / `Database.delete` dispatch to
(`can Persist`, typed-emission Amendment 15; the compiler checks every stored
field against the entity: DATA001, DATA002, DATA005), emits the class
`PostData` with the `queries:` methods (called as `Post.data.popular(10)`),
the query helpers of `Post` and the `PagedResult_Post` / `CursorResult_Post`
classes. A companion creates no table: tables come from `migrate` blocks.

## Reading

`E.find:`, `E.first:`, `E.findOrFail:`, `E.count:`, `E.exists:`,
`E.paginate:`, `E.cursor:` on the entity name. A clause that takes a list is
a block with one entry per line (`where:`, `order:`, `select:`, `include:`,
`link:`); a clause that takes one value is one line (`limit:`, `offset:`,
`page:` / `perPage:` for `paginate`, `after:` / `perPage:` / `by:` for
`cursor`). Each query becomes one expression that builds the SQL at run
time; run-time values are bound parameters. `include: <relation>` joins the
relation declared in `relations:` and returns each row once. Joins under an
alias and aggregates go in report classes with `db.queryAs(Row):`.

## Writing

`Database.save(entity)`, `Database.delete(entity)`,
`Database.deleteOrFail(entity)`, `Database.saveAll(list)`,
`Database.deleteAll(list)` — none returns a value; a failure raises an error
that starts with its data-error case (`constraint-violation: ...`). Group
writes in `transaction:` (flat — no nesting). Schema changes go in
`migrate "001_name":` blocks with `up:` / `down:` SQL or schema helpers.
Raw SQL: `db.query:` (rows as `list<pairs<string, any>>`), `db.queryAs(T):`
(rows built with `T.fromData`) and `db.execute:` (a write, returns nothing).

## Tenant isolation

An entity with a `tenantId` field is not filtered behind the reader's back
(decision AUT-39): a query of tenant-owned rows writes `tenantId == tenant`,
with the tenant from `auth.tenant.require(req)` (frame.auth).

## Building and testing

```bash
CLN_COMPILER=~/.cleen/bin/cln bash build.sh
bash ../../scripts/test-plugins.sh                       # plugin helper tests (tests/)
CLEEN_SERVER=~/.cleen/bin/clean-server ../../scripts/run-framework-tests.sh unit/plugins/data
```

## Plugin contracts

- `lifecycle` — `module_helpers_are_roots = true`; `emit_module_helpers_typed`
  emits `can Persist:` and `class Database`.
- `bridge-host-classes` — every `_db_*` bridge declares `hosts = ["server"]`.
