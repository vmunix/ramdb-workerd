use super::*;
use model::{Guard, Op, Reason, Value};
use ramdb_ops::{Attempt, Change, Command, Record};
use serde_json::from_value;

#[test]
fn wire_requests_require_objects_at_every_level() {
    let schema = json!({"stock":{"kind":"counter"}});
    let op = json!({"kind":"increment","field":"stock","by":1});
    let positional = json!(["increment", "stock", 1]);
    assert!(from_value::<Object<Read>>(json!([schema, 1])).is_err());
    assert!(from_value::<Object<Submit>>(json!([schema, "id", 1, op])).is_err());
    assert!(
        from_value::<Object<Read>>(json!({"schema":{"stock":["counter",0,10]},"key":1})).is_err()
    );
    assert!(
        from_value::<Object<Submit>>(json!({"schema":schema,"id":"id","key":1,"op":positional}))
            .is_err()
    );
    assert!(
        from_value::<Object<Transaction>>(json!({
            "schema":schema,"id":"id","edits":[{"key":1,"op":positional}]
        }))
        .is_err()
    );
}

#[test]
fn invalid_input_cannot_pin_a_schema_or_consume_an_id() {
    let dir = tempfile::tempdir().unwrap();
    let owner = Arc::new(Owner {
        path: dir.path().into(),
        store: OnceCell::new(),
    });
    tokio::runtime::Builder::new_current_thread()
        .build()
        .unwrap()
        .block_on(async {
            let write = |key: u32, min: i64, by: i64| {
                let request = from_value(json!({
                    "schema":{"stock":{"kind":"counter","min":min}},
                    "key":key,"id":"x","op":{"kind":"decrement","field":"stock","by":by}
                }))
                .unwrap();
                submit(State(owner.clone()), Ok(Json(request)))
            };
            for request in [write(METADATA, 0, 1), write(1, 1, 1), write(1, 0, i64::MIN)] {
                assert!(matches!(request.await, Err(Error::Invalid)));
            }
            assert!(owner.store.get().is_none());
            assert!(write(1, -1, 1).await.is_ok());
            assert!(matches!(write(1, 0, 1).await, Err(Error::Mismatch)));
            assert!(matches!(write(2, -1, 1).await, Err(Error::Conflict)));
        });
}

#[test]
fn safe_integer_endpoints_and_ordered_deltas() {
    let max = (1_i64 << 53) - 1;
    let mut row = Row::default();
    for (by, expected) in [
        (100, 100),
        (10, 110),
        (8, 118),
        (-12, 106),
        (max - 106, max),
    ] {
        let op = Op::Delta {
            field: "stock".into(),
            by,
            min: -max,
            max,
            condition: None,
        };
        let Change::Set(next, Reply::Value(value)) = row.apply(&op) else {
            panic!()
        };
        assert_eq!(value, expected);
        row = next;
    }
    let op = Op::Delta {
        field: "stock".into(),
        by: 1,
        min: -max,
        max,
        condition: None,
    };
    assert!(matches!(
        row.apply(&op),
        Change::Keep(Reply::Rejected(Reason::AboveMax))
    ));
}

#[test]
fn full_sets_fit_and_duplicate_members_are_successful() {
    let dir = tempfile::tempdir().unwrap();
    let db = ramdb::Database::open(dir.path(), ramdb::Config::default()).unwrap();
    let members = (0..64)
        .map(|i| format!("{}{:02}", "\"".repeat(46), i))
        .collect::<std::collections::BTreeSet<_>>();
    let field = |i| format!("{}{}", "a".repeat(31), i);
    let row = Row::Data(
        (0..8)
            .map(|i| (field(i), Value::Members(members.clone())))
            .collect(),
    );
    assert!(db.item_fits(4, serde_json::to_vec(&row).unwrap().len()));
    let add = |value| Op::Member {
        field: field(0),
        value,
        add: true,
    };
    let duplicate = add(members.first().unwrap().clone());
    assert!(matches!(
        row.apply(&duplicate),
        Change::Set(_, Reply::Changed(false))
    ));
    let extra = add("\\".repeat(48));
    let Change::Keep(reason) = row.apply(&extra) else {
        panic!()
    };
    assert_eq!(reason, Reply::Rejected(Reason::SetFull));
    let command = Command::new("x".repeat(64), METADATA - 1, extra);
    assert!(db.item_fits(68, serde_json::to_vec(&(command, reason)).unwrap().len()));
}

#[test]
fn guarded_baskets_validate_the_whole_request_and_replay_the_whole_decision() {
    let dir = tempfile::tempdir().unwrap();
    let owner = Arc::new(Owner {
        path: dir.path().into(),
        store: OnceCell::new(),
    });
    let schema = json!({
        "price": {"kind":"integer"},
        "stock": {"kind":"counter","min":0},
        "buyers": {"kind":"set"}
    });
    let reserve = |price| {
        json!({"key":1,"op":{
            "kind":"decrement","field":"stock","by":1,
            "where":{"field":"price","equals":price}
        }})
    };
    let add = json!({"key":2,"op":{"kind":"add","field":"buyers","value":"ana"}});
    let increment = json!({"key":1,"op":{"kind":"increment","field":"stock","by":2}});
    let price = json!({"key":1,"op":{"kind":"assign","field":"price","value":199}});
    let request = |id: &str, edits| {
        let body = from_value(json!({"schema":schema,"id":id,"edits":edits})).unwrap();
        transaction(State(owner.clone()), Ok(Json(body)))
    };
    let decode = |r: Response| async {
        let bytes = axum::body::to_bytes(r.into_body(), 65536).await.unwrap();
        serde_json::from_slice::<serde_json::Value>(&bytes).unwrap()
    };
    let runtime = tokio::runtime::Builder::new_current_thread()
        .build()
        .unwrap();
    runtime.block_on(async {
        for invalid in [
            json!([]),
            json!(vec![&add; MAX_EDITS + 1]),
            json!([reserve(1),{"key":METADATA,"op":add["op"]}]),
            json!([reserve(1),{"key":1,"op":{"kind":"assign","field":"stock","value":1}}]),
            json!([reserve(9007199254740992_i64)]),
        ] {
            assert!(matches!(request("a", invalid).await, Err(Error::Invalid)));
        }
        assert!(owner.store.get().is_none());
        // Both stock and price are wrong. Price takes precedence.
        let rejected = json!([add, reserve(1), price]);
        let result = decode(request("a", rejected.clone()).await.unwrap()).await;
        assert_eq!(
            result,
            json!({"status":"rejected","index":1,"reason":"condition_failed"})
        );
        for changed in [
            json!([add, reserve(1), increment]),
            json!([add, reserve(2), price]),
            json!([price, add, reserve(1)]),
        ] {
            assert!(matches!(request("a", changed).await, Err(Error::Conflict)));
        }
        let store = owner.store.get().unwrap();
        let before = store.view.snapshot().unwrap();
        let basket = json!([price, increment, reserve(199), add, add, reserve(199)]);
        let applied = decode(request("b", basket).await.unwrap()).await;
        assert_eq!(
            applied,
            json!({"status":"applied","replies":[
                {"value":199},{"value":2},{"value":1},{"changed":true},{"changed":false},{"value":0}
            ]})
        );
        let after = store.view.snapshot().unwrap();
        let read = |snap: &ramdb_ops::Snapshot<Row>, key| json!(snap.get(key).read(&store.schema));
        assert_eq!(read(&before, 1)["price"], 0);
        assert_eq!(read(&before, 2)["buyers"], json!([]));
        assert_eq!(read(&after, 1)["price"], 199);
        assert_eq!(read(&after, 2)["buyers"], json!(["ana"]));
        assert_eq!(decode(request("a", rejected).await.unwrap()).await, result);
        assert!(request("max", json!(vec![&add; MAX_EDITS])).await.is_ok());
    });
}

#[test]
fn only_the_winning_basket_updates_its_other_record() {
    let dir = tempfile::tempdir().unwrap();
    let (table, view) = Table::<Row>::open(dir.path()).unwrap();
    let delta = |by| Op::Delta {
        field: "stock".into(),
        by,
        min: 0,
        max: 10,
        condition: None,
    };
    let runtime = tokio::runtime::Builder::new_current_thread()
        .build()
        .unwrap();
    runtime.block_on(async {
        assert_eq!(
            table.submit("seed", 0, delta(1)).await.unwrap(),
            Receipt::Reply(Reply::Value(1))
        );
        let mut tasks = tokio::task::JoinSet::new();
        for key in 1..=32 {
            let table = table.clone();
            tasks.spawn(async move {
                let edits = vec![(key, delta(1)), (0, delta(-1))];
                (key, table.try_all(key.to_string(), edits).await.unwrap())
            });
        }
        let mut winners = Vec::new();
        while let Some(task) = tasks.join_next().await {
            match task.unwrap() {
                (key, Receipt::Reply(Decision::Applied { .. })) => winners.push(key),
                (
                    _,
                    Receipt::Reply(Decision::Rejected {
                        index: 1,
                        reason: Reply::Rejected(Reason::BelowMin),
                    }),
                ) => {}
                other => panic!("unexpected basket decision: {other:?}"),
            }
        }
        assert_eq!(winners.len(), 1);
        let snapshot = view.snapshot().unwrap();
        let schema = from_value(json!({"stock":{"kind":"counter","min":0,"max":10}})).unwrap();
        for key in 0..=32 {
            let row = snapshot.get(key).read(&schema);
            assert_eq!(json!(row)["stock"], i64::from(key == winners[0]));
        }
    });
}

#[test]
fn old_deltas_keep_their_identity_and_large_basket_receipts_fit() {
    let old = json!({"Delta":{"field":"stock","by":-1,"min":0,"max":100}});
    let op: Op = from_value(old.clone()).unwrap();
    assert_eq!(json!(op), old);
    let null = json!({"kind":"decrement","field":"stock","by":1,"where":null});
    assert!(from_value::<Edit>(null).is_err());
    let positional = json!({"kind":"decrement","field":"stock","by":1,"where":["price",199]});
    assert!(from_value::<Edit>(positional).is_err());
    let line = json!([1,{"kind":"increment","field":"stock","by":1}]);
    assert!(from_value::<Object<Line>>(line).is_err());
    assert!(from_value::<Object<Transaction>>(json!([{}, "order", []])).is_err());
    let dir = tempfile::tempdir().unwrap();
    let db = ramdb::Database::open(dir.path(), ramdb::Config::default()).unwrap();
    let max = (1_i64 << 53) - 1;
    for member in [true, false] {
        let edits = (0..MAX_EDITS)
            .map(|_| {
                let field = "s".repeat(32);
                let op = if member {
                    Op::Member {
                        field,
                        value: "\\".repeat(48),
                        add: false,
                    }
                } else {
                    Op::Delta {
                        field,
                        by: -max,
                        min: -max,
                        max,
                        condition: Some(Guard {
                            field: "p".repeat(32),
                            equals: -max,
                        }),
                    }
                };
                (METADATA - 1, op)
            })
            .collect();
        let replies = (0..MAX_EDITS).map(|_| Reply::Value(-max)).collect();
        let attempt = Attempt {
            edits,
            decision: Decision::Applied { replies },
        };
        assert!(db.item_fits(68, serde_json::to_vec(&attempt).unwrap().len()));
    }
}
