---
title: "Setting up Rust"
date: 2026-11-24
description: ""
tags: ["essays"]
back: true
---

```rust 

    use axum::{http::StatusCode, response::IntoResponse, routing::get, Router};
    use tokio::net::TcpListener;

    #[tokio::main]
    async fn main() {
        let listener = TcpListener::bind("0.0.0.0:3000").await.unwrap();
        let app = Router::new().route("/health_check", get(health));
        axum::serve::serve(listener, app).await.unwrap();
    }

    async fn health() -> impl IntoResponse {
        StatusCode::OK
    }

```

If two tests run this same code, then there is port conflict. So, we add `0` instead of `3000`. OS assigns a random port everytime. But a new problem is we don't know what is the port that OS assigned to it.  

```rust 

    use axum::{http::StatusCode, response::IntoResponse, routing::get, Router};
    use tokio::net::TcpListener;

    #[tokio::main]
    async fn main() {
        let listener = TcpListener::bind("0.0.0.0:0").await.unwrap();
        println!("Address: {:?}", listener.local_addr());
        let app = Router::new().route("/health_check", get(health));
        axum::serve::serve(listener, app).await.unwrap();
    }

    async fn health() -> impl IntoResponse {
        StatusCode::OK
    }

```

`.local_addr()` gives `Result<SocketAddr>`. We wanna move this code as a `run()` function inside `lib.rs`. Why? Because `main` code is compiled to a binary and each test runs as a separate crate and can only access library. To allow tests to access this code, we move it to `lib`. 

### Which are the lines of codes that we move?
```rust

    let app = Router::new().route("/health_check", get(health));
    axum::serve::serve(listener, app).await.unwrap();


```

`Why is listener not being moved?` There is a pretty simple answer to this: Dependency Injection(giving control to the caller). If the listener is kept at run, the port address is stuck there. In production, if a new port is created after every restart, then client can't find it but tests need different ports each time. That's why run() takes an already-bound listener: whoever calls it (main with port 3000, or a test with port 0) stays in control of the address.

So, the new `lib.rs` is:

```rust 

    use axum::{routing::get, Router};
    use tokio::net::TcpListener;

    use crate::health::health;

    pub mod health;
    pub mod types;

    pub async fn run(listener: TcpListener) {
        let app = Router::new().route("/health_check", get(health));
        axum::serve::serve(listener, app).await.unwrap();
    }

```

```rust 

    use teletest::run;
    use tokio::net::TcpListener;

    #[tokio::main]
    async fn main() {
        let listener = TcpListener::bind("0.0.0.0:3000").await.unwrap();
        println!("Address: {:?}", listener.local_addr());
        run(listener).await;
    }

```

We have to use `teletest` and not `crate` because cargo treats `lib` as a separate crate and `main` has to call `teletest`. But modules like `health` can use `crate` because they fall in the same crate.

## Test 
We wrote our first test.
```rust 

    use reqwest::StatusCode;
    use teletest::run;
    use tokio::net::TcpListener;

    #[tokio::test]
    async fn test_health_check() {
        let client = reqwest::Client::new();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let address = format!("http://{}", address);
        run(listener).await;
        let response = client
            .get(format!("{}/health_check", address))
            .send()
            .await
            .unwrap();

        assert_eq!(response.status(), StatusCode::OK)
    }

```

But this hangs because the `run` function runs in the main thread blocking until it returns which it doesn't because server is eternally listening. The solution is to run it as a background task in a single thread and runs concurrently with main task.

```rust 

    use reqwest::StatusCode;
    use teletest::run;
    use tokio::net::TcpListener;

    #[tokio::test]
    async fn test_health_check() {
        let client = reqwest::Client::new();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let address = format!("http://{}", address);
        
        tokio::spawn(async move {
            run(listener).await;
        });

        let response = client
            .get(format!("{}/health_check", address))
            .send()
            .await
            .unwrap();

        assert_eq!(response.status(), StatusCode::OK)
    }

```

## A little refactor 
```rust 

    use reqwest::StatusCode;
    use teletest::run;
    use tokio::net::TcpListener;

    async fn spawn_app() -> String {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let address = format!("http://{}", address);
        println!("address: {}", address);

        tokio::spawn(async move {
            run(listener).await;
        });

        address
    }

    #[tokio::test]
    async fn test_health_check_status() {
        let address = spawn_app().await;
        let client = reqwest::Client::new();

        let response = client
            .get(format!("{}/health_check", address))
            .send()
            .await
            .unwrap();

        assert_eq!(response.status(), StatusCode::OK)
    }

    #[tokio::test]
    async fn test_health_check_content_length() {
        let address = spawn_app().await;
        let client = reqwest::Client::new();
        let response = client
            .get(format!("{}/health_check", address))
            .send()
            .await
            .unwrap();

        assert_eq!(response.content_length(), Some(0));
    }

```

## Configurations 
To manage configurations, we create a file `configurations.rs`.

```rust 

    #[derive(Clone, Debug)]
    pub struct Application {
        host: String,

        port: u16,
    }

    #[derive(Clone, Debug)]
    pub struct DatabaseSettings {
        user: String,

        password: Option<String>,

        host: String,

        port: u16,

        db_name: String,
    }

```

Password can be empty so we are using `Option`. Ports are expressed in 16-bits with possible values from `0 to 65,535` and a `int` type to represent that range is `u16`.
For passwords, we use `secrecy` crate because when the passwords are logged it doesn't print the actual value. On top of that to use it we need to use `expose_secret()` function and once it goes out of scope, SecretString is wiped off of memory. 

### Why does config live in a YAML file instead of being hard-coded in main.rs, and why does the DB config use separate fields instead of one URL?
If the host and port are hardcoded then in prod they can only deploy it in one machine. To run it on  a different machine, we would have to change it again.

DB's name would be changed for different tests for different requirements. This can cause flaky tests which can be solved by giving each database its own name.

```shell

    A and B share one database. A inserts "Pay Bills", and B inserts "Payout Help". Then A searches for pay.

    How many rows does A get back: 1 or 2? -> 2. 
    And on another run, if B happens to insert after A searches, A gets 1 and passes.

    Same code, different result each run. That's a flaky test: it passes or fails depending on timing.

```

## Database

For connecting to database:

```rust 

    // configutation.rs 
    impl DatabaseSettings {
        pub fn connect_options(&self) -> PgConnectOptions {
            let options = PgConnectOptions::new()
                .username(&self.user)
                .host(&self.host)
                .port(self.port) 
                .database(&self.db_name);

            match &self.password {
                Some(p) => options.password(p.expose_secret()),
                None => options,
            }
        }
    }

```

```rust

    // lib.rs 
    
    let app = Router::new().route("/health_check", get(health));
    axum::serve::serve(listener, app)
        .await
        .unwrap()
        .with_state(connection);

```

```rust 
    
    // main.rs 
    let connection = PgConnection::connect_with(&settings.database.conne        ct_options())
        .await
        .expect("Failed to connect to database");
    run(listener, connection).await;

```

When we compile this:

```shell
    
    error[E0277]: the trait bound `PgConnection: Clone` is not satisfied
       --> src/lib.rs:12:15
        |
     12 |     let app = Router::new()
        |               ^^^^^^^^^^^^^ the trait `Clone` is not implemented for `PgConnection`


```

It is because, axum gives a connection to each handler and it cannot be cloned because it is a TcpConnection underneath. We can use `Arc` but each handler needs a `&mut PgConnnection` and `Arc` doesn't give that. `Mutex` would create a long waiting time: when a query is running, we cannot run any other query until it finishes. 

## SQL Design Choice

```rust

    // search.rs 
    use axum::{extract::{Query, State}, Json,};
    use sqlx::PgPool;
    use crate::types::{SearchHit, SearchParams};

    pub async fn search(
        State(pool): State<PgPool>,
        Query(params): Query<SearchParams>,
    ) -> Json<Vec<SearchHit>> {
        let hits = sqlx::query_as(
            "SELECT idx, title, service_type, search_order FROM nodes WHERE title ILIKE $1 AND is_obsolete IS NOT TRUE ORDER BY search_order;",
        )
            .bind(format!("%{}%", params.q))
            .fetch_all(&pool)
            .await
            .unwrap();
        Json(hits)
    }

```

Instead of this:

```rust 

    let sql = format!(
        "SELECT idx, title FROM nodes WHERE title ILIKE '%{}%'",
        params.q
    );
    sqlx::query(&sql).fetch_all(&pool).await

```
If we use this and if user sends `x'; DROP TABLE nodes; --'` then it deletes the nodes table, which is SQL injection. -- comments out the rest and user's ' closes the quote. The query becomes `SELECT idx, title FROM nodes WHERE title ILIKE '%x'; DROP TABLE nodes; --%'.

But if we write it:

```rust 

    sqlx::query_as("SELECT idx, title FROM nodes WHERE title ILIKE $1")
        .bind(format!("%{}%", params.q))

```

Postgres receives query and value. It first parses the query and then plugs in the value, which it receives not as a query but as a string to compare. Postgres searches for columns with `x'; DROP TABLE nodes; --` literal value.

#### The Solution 
The solution is using a `PgPool`. It is a manager not a waiter. It points to a pool of `PgConnection`, so it can be cloned. It provides one `PgConnection` to one query so only one query gets one &mut use of one connection. The waiting time is only for the (N+1)th query and only until a connection returns.
When multiple connections access the same database:
- if the rows are different, it makes changes to two rows in parallel
- if the rows are same then, database locks the row until the first transaction finishes.

## Dockerfile 

```Dockerfile
    
    FROM rust:1.99 
    WORKDIR /app 
    COPY . . 
    RUN cargo build --release 
    ENTRYPOINT ["./target/release/teletest"]

```

- FROM rust:1.99 -> Start from a rust image 
- WORKDIR /app -> create an app directory and cds into the /app
- COPY . . -> copy the project into the /app excluding the files in .dockerignore
- RUN cargo build --release  -> run this while building image 
- ENTRYPOINT ["./target/release/teletest"] -> it runs every time a new container runs

Now `docker build -t teletest .`. `-t` gives a tag to the image, without it we would have to copy paste the id everytime. Docker looks for Dockerfile in directory `.`.

We then run `docker run -p 3000:3000 teletest` which redirects every request on `localhost:3000` to the port `3000` of the container. But this command fails with:

```shell
    
    hread 'main' (1) panicked at src/main.rs:12:10:
    Failed to connect to database: PoolTimedOut
    note: run with `RUST_BACKTRACE=1` environment variable to display a backtrace

    What's next:
        Debug this container error with Gordon → docker ai "help me fix this container error"


```

Not immediately but after a while. This happens because the app tries to connet to postgres at `127.0.0.1:5432` which is a loopback address i.e. it can listen to connections only inside the machine it is running in. The postgres is running inside my computer not in the container, so it cannot connect to the postgres. The connection is refused, sqlx keeps retrying until the pool's 30-second timeout, then panics with PoolTimedOut. So, the solution is `0.0.0.0`.

The solution is to use name the host in database settings as host.docker.internal which points to the machine the container is running on. Similarly, loopback address accepts connections from its own machine only but using `0.0.0.0` accepts connections from any network interface.

## Test Result 
`curl -i "http://localhost:3000/search?q=%25"` gives out even electricity. `%` means match everything. Eg: `%pay` anything + pay, `pay%` pay + anything and `%pay%` anything + pay + anything. 25 in hex is 37 which in ASCII is `%`. `format!("%{}%", params.q)` converts it to `%%%`. So, it mactches all the titles.

## Telemetry 
Telemetry data is information about the running application collected automatically, used to inspect the state of the appliation. 

Observability is about asking arbitrary questions without having to know what to ask in the first place. We look at the logs, look at the logs and find out the problem. 

Logger is a middleware that captures every incoming reqeuest in the server. And instrumentation is the act of inserting the log statements in the application. It is done by the log crate. It doesn't print the log to the terminal or to the file itself. Rather, log stores a pointer to the backend which processes the log. 

### Problem with log 
Log is isolated but a request is a tree: `request -> search -> DB query`. If we add request_id to each request then we can solve it to a certain exent but what about the code which is not in our control: like `sqlx`, `axum`. Passing request_id to downstream functions is not a great and sustainable idea. 

### Tracing
Tracing has spans which can be entered and exited by a particular request. But the problem here is, in rust async functions can't run in one go. An async function might enter the span and it's span is read from the thread. Only dropping the guard(going out of scope) resets the span. But in this case when an async function is awaiting, it is removed from a thread, and the new async function reads the same old span and uses it as a parent. 

```rust

    async fn search_broken(q: &'static str, db_ms: u64) {
        let span = info_span!("search", q);
        let _guard = span.enter();
        info!("searching");
        tokio::time::sleep(Duration::from_millis(db_ms)).await; // pretend DB query
        info!("found results");
    }

```

```shell

    2026-11-25T08:24:03.333400Z  INFO span_demo: ===== BROKEN =====
    2026-11-25T08:24:03.333478Z  INFO search{q="pay"}: span_demo: searching
    2026-11-25T08:24:03.333506Z  INFO search{q="pay"}:search{q="topup"}: span_demo: searching
    2026-11-25T08:24:03.436032Z  INFO search{q="pay"}:search{q="topup"}: span_demo: found results
    2026-11-25T08:24:03.535063Z  INFO search{q="pay"}: span_demo: found results


```

.instrument(span) attaches the span to the future instead of the thread. Every time the executor polls the future, the span is entered; every time the future pauses at an .await, the span is exited. So the span can be entered and exited many times, and it closes once when the future completes. Because it travels with the future, it stays correct even if the future resumes on a different thread.

```rust 

    async fn search_fixed(q: &'static str, db_ms: u64) {
        let span = info_span!("search", q);
        async move {
            info!("searching");
            tokio::time::sleep(Duration::from_millis(db_ms)).await; // pretend DB query
            info!("found results");
        }
        .instrument(span)
        .await
    }

```

```shell
    
    2026-11-25T08:24:03.535202Z  INFO span_demo: ===== FIXED =====
    2026-11-25T08:24:03.535251Z  INFO search{q="pay"}: span_demo: searching
    2026-11-25T08:24:03.535303Z  INFO search{q="topup"}: span_demo: searching
    2026-11-25T08:24:03.637792Z  INFO search{q="topup"}: span_demo: found results
    2026-11-25T08:24:03.737158Z  INFO search{q="pay"}: span_demo: found results

```

### Log
```shell

    log::info!("search for {} found {} results in {}ms", q, n, ms);
    ELK receives one string:
    search for electricity found 0 results in 42ms
    search for top up found 5 results in 31ms
    search for ncell found 0 results in 28ms

```

If I want searches that resulted in zero searches, a regex needs to be written. 

### Tracer 
```shell
    
    tracing::info!(query = %q, results = n, duration_ms = ms, "search done");
    ELK receives separate, named values (with the JSON formatter):
    {"msg":"search done", "query":"electricity", "results":0, "duration_ms":42}
    {"msg":"search done", "query":"top up",      "results":5, "duration_ms":31}
    {"msg":"search done", "query":"ncell",       "results":0, "duration_ms":28}

```

But in tracing everything is stored as a key-value pair and not using String interpolation. After string interpolation, q and results stop becoming separate values and are merged. 

## Subscriber

```rust

    let span = info_span!("search", q = "pay");
    info!("found s");

```

It logs:

```shell
    
    INFO search{q = "pay"}: found s

```

How does `INFO search{q = "pay"}` appear in the log even when it is not in `found s`. It is because Subscriber stores the span context when it is created. 
But different use cases might differ the way we want to use it. Someone might just want text, another might want json, another person might want a trace level of info and so forth. So, for that reason, the four jobs of Subscriber trait(what the receiver must be able to do):
- store span context
- filter 
- format(text/json)
- output

Registry is a struct which implements Subscriber trait but only stores the span context(bookkeeping). 
Layer is a trait which allows for composable processing on top of Registry. It reads Registry's data, adds focused behavior, and allows us to create processing pipeline for span data. 

tracing gives macros that announce spans and events. App installs a subscriber into the global dispatcher which listens to those events. Every macro call looks it up there and hands it the span or the event. Registry stores the span context and Layer filters, formats and prints them.

```rust 

    use tracing_subscriber::{fmt, layer::SubscriberExt, util::SubscriberInitExt, EnvFilter, Registry};

    pub fn init_tracing() {
        let filter = EnvFilter::try_from_default_env()
            .unwrap_or_else(|_| EnvFilter::new("info"));

        Registry::default()
            .with(filter)
            .with(fmt::layer())
            .init();
    }

```

The two new imports, SubscriberExt and SubscriberInitExt, are extension traits. They're what add the .with() and .init() methods to Registry. Without them in scope, the compiler says the methods don't exist.

## Prettier Log 
`log::info!` sends the values as String and `tracing::info!` sends them as key-value pairs. But `fmt::layer()` chooses to print as text. We are switching to something that prints as a Json. Registry provides each span with a generic container with one value per type. JsonStorageLayer prepares JsonStorage struct when the span is created -> adds all the request details + parent details(if there is a conflict, their own value win) in span extensions in proper json. BunyanFormatter reads and prints it. In `fmt`, it calls the parent everytime and doesn't store parents' data. 

| task | `fmt::layer()` | bunyan (`JsonStorageLayer` + `BunyanFormattingLayer`) |
|---|---|---|
| **1. Remember spans** | **Registry:** ID, parent, empty box. **fmt** stores the span's **own** fields as a **text string** (`FormattedFields`) in the box. | **Registry:** ID, parent, empty box. **JsonStorageLayer** stores own **+ parent's** fields as a **key-value map** (`JsonStorage`) in the box. Child's own value wins on a clash. |
| **2. Filter** | EnvFilter (`RUST_LOG`) vetoes spans/events before any layer sees them | EnvFilter, the same |
| **3. Format** | **fmt** reads its own box + **walks up the parents** → one text line: `request{method=GET}:fetch{q="pay"}: msg` | **BunyanFormattingLayer** reads JsonStorageLayer's map (no walking) → one flat JSON object: `{"method":"GET","q":"pay","msg":"..."}` |
| **4. Output** | fmt → stdout | BunyanFormattingLayer → stdout (whatever writer you pass, `std::io::stdout` here) |
| **When it prints** | on each **event** (spans show only as a prefix) | span **created** → `[NAME - START]`, span **closed** → `[NAME - END]` + `elapsed_milliseconds`, each **event** → `[NAME - EVENT]` |
| **Layers involved** | 1 (fmt does steps 1, 3 and 4) | 2 (JsonStorage does step 1, Bunyan does 3 and 4) |
| **Order matters?** | No, one layer writes and reads its own box | **Yes.** JsonStorageLayer must be added **before** Bunyan, because the writer has to run before the reader |
| **Trade-off** | No copying; walks the parents on every print | Copies the parent's fields once at creation (a little memory); fast prints |
| **Good for** | Humans reading a terminal | Machines (ELK, Grafana) that query by field, like `request_id` |

## #[tracing::instrument]
It puts a labeled stopwatch around a function. It starts when a function starts and ends with it, with elapsed time. It does everything that we had to do using `.instrument()`.

result_count can be added in the log as a field. tracing lets us define fields beforehand with empty values. But empty values are not printed in the logs. 

```rust

    let hits = sqlx::query_as(
        "SELECT title,
            cta_title,
            service_type,
            COALESCE(app_url, '')  AS app_url,
            COALESCE(web_url, '')  AS web_url,
            COALESCE(icon_url, '') AS icon_url,
            COALESCE(scope, '')    AS scope,
            start_date,
            end_date,
            search_order 
        FROM nodes 
        WHERE (title ILIKE $1 OR keywords ILIKE $1 OR extra_keywords ILIKE $1) 
        AND is_obsolete IS NOT TRUE 
        ORDER BY 
            CASE 
                WHEN title ILIKE $2 THEN 0 
                WHEN title ILIKE $1 THEN 1 
                WHEN keywords ILIKE $1 THEN 2 ELSE 3 
            END, 
        search_order, 
        idx DESC 
        LIMIT 100;",
    )
    .bind(format!("%{}%", query))
    .bind(&query)
    .fetch_all(pool)
    .await?;

    tracing::Span::current().record("result_count", hits.len());
    Ok(hits)

```

Our code is structured in such a way that, `?` returns early and result_count is never recorded if there is an error and it doesn't print result_count as if the result_count = 0. 

#[tracing::instrument(skip(pool), fields(result_count = tracing::field::Empty), err)]. We add err to #[instrument] so a failed query logs one ERROR event inside the search_nodes span, where the failure happened. We remove the handler's error! so one failure produces one ERROR line. The logs now show both truths: the HTTP request succeeded (200 [], per the spec), and the search failed. 

## Design Choice
```rust 

    #[derive(Debug, FromRow)]
    pub struct NodeRow {
        pub idx: i32,

        pub keywords: Option<String>,

        pub extra_keywords: Option<String>,

        pub hidden_queries: Option<String>,

        pub title: String,

        pub cta_title: Option<String>,

        pub service_type: String,

        pub search_order: i32,

        pub start_date: Option<NaiveDate>,

        pub end_date: Option<NaiveDate>,

        pub app_url: String,

        pub web_url: String,

        pub icon_url: String,

        pub scope: String,
    }

```

We are adding one more struct on top of SearchHit because SearchHit is sent as a response and we can't send hidden_queries in the repsonse while we need it for ranking.   

## Word-start matching: naive vs precomputed

### Why we switched from contains??
`contains` matches Repayment plan but we only want a match if the start of the word contains the query. We want to match `emi` when `q = emi` not `Remittance`.

### naive 

1. Which function did the filter call inside the loop?
-> whole_word_match

2. What did that function do on every call, before checking?
-> It normalized every word. 

3. What time did it give?
-> 11ms

4. What did normalize create each time it ran?
-> New string allocation

5. How many times per request? (Nodes × fields × strings per call.)
-> 60, 000

### version 2: precomputed
So, we moved normalizing the text while loading, query is alloated once per request and it gives 3ms.
- q is the same for every node in one request → compute it once per request (outside the loop)
- the node text is the same for every request → compute it once at load

Hoisting is moving the computation to the outmost layer where its input stops changing.


## Test the test: a passing test can pass by luck (2026-12-01)

Bug: the sort's bucket 2 used `keywords_norm == q` (whole string equal) instead of a
word-start match, so keyword matches fell into bucket 3 with extra_keywords matches.

First test version passed **even with the bug**: both nodes landed in bucket 3, a tie,
and the tiebreaker `Reverse(idx)` (highest idx first) happened to put the keyword node
(idx 2) first. Right answer, wrong reason.

Fix: swap the idx values so the keyword node has the lower idx. Now the tiebreaker
points the wrong way, and only correct bucket logic can put the keyword node first.
Verified: fails with `==`, passes with `matches_word_start`.

Lesson: after writing a test, put the bug back and check that the test fails.
Make test data where the tiebreakers disagree with the expected answer.

switched to sort_by_cached_key; expected fewer bucket computations; single-run timings too coarse to confirm (~3 → ~2 ms).
