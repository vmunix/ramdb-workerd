use super::Object;
use ramdb_ops::{Change, Record};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};

const MAX: i64 = (1 << 53) - 1;
const SET_SIZE: usize = 64;

pub(super) type Schema = BTreeMap<String, Object<Field>>;

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub(super) enum Field {
    Counter {
        #[serde(default = "minimum")]
        min: i64,
        #[serde(default = "maximum")]
        max: i64,
    },
    Integer {},
    Set {},
}

fn minimum() -> i64 {
    -MAX
}
fn maximum() -> i64 {
    MAX
}

pub(super) fn valid(schema: &Schema) -> bool {
    (1..=8).contains(&schema.len())
        && schema.iter().all(|(name, Object(field))| {
            (1..=32).contains(&name.len())
                && name.as_bytes()[0].is_ascii_alphabetic()
                && name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
                && match field {
                    Field::Counter { min, max } => {
                        (-MAX..=0).contains(min) && (0..=MAX).contains(max)
                    }
                    _ => true,
                }
        })
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub(super) enum Edit {
    Increment {
        field: String,
        by: i64,
    },
    Decrement {
        field: String,
        by: i64,
        #[serde(rename = "where", default, deserialize_with = "guard")]
        condition: Option<Guard>,
    },
    Assign {
        field: String,
        value: i64,
    },
    Add {
        field: String,
        value: String,
    },
    Remove {
        field: String,
        value: String,
    },
}

#[derive(Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Guard {
    pub field: String,
    pub equals: i64,
}

// Only omission means unconditional. An explicit null is a malformed guard.
fn guard<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Option<Guard>, D::Error> {
    Object::<Guard>::deserialize(d).map(|g| Some(g.0))
}

// Only validated operations reach the writer. Bounds come from the store,
// not from an individual edit. The full operation is also the replay identity.
#[derive(Debug, Eq, PartialEq, Serialize, Deserialize)]
pub(super) enum Op {
    Delta {
        field: String,
        by: i64,
        min: i64,
        max: i64,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        condition: Option<Guard>,
    },
    Assign {
        field: String,
        value: i64,
    },
    Member {
        field: String,
        value: String,
        add: bool,
    },
}

impl Edit {
    pub(super) fn resolve(self, schema: &Schema) -> Option<Op> {
        let delta = |field: String, by: i64, condition: Option<Guard>| {
            let Field::Counter { min, max } = schema.get(&field)?.0 else {
                return None;
            };
            if let Some(guard) = &condition {
                let Field::Integer {} = schema.get(&guard.field)?.0 else {
                    return None;
                };
                if !(-MAX..=MAX).contains(&guard.equals) {
                    return None;
                }
            }
            Some(Op::Delta {
                field,
                by,
                min,
                max,
                condition,
            })
        };
        let add = matches!(self, Self::Add { .. });
        match self {
            Self::Increment { field, by } if (1..=MAX).contains(&by) => delta(field, by, None),
            Self::Decrement {
                field,
                by,
                condition,
            } if (1..=MAX).contains(&by) => delta(field, -by, condition),
            Self::Increment { .. } | Self::Decrement { .. } => None,
            Self::Assign { field, value } => {
                let Field::Integer {} = schema.get(&field)?.0 else {
                    return None;
                };
                (-MAX..=MAX)
                    .contains(&value)
                    .then_some(Op::Assign { field, value })
            }
            Self::Add { field, value } | Self::Remove { field, value } => {
                let Field::Set {} = schema.get(&field)?.0 else {
                    return None;
                };
                ((1..=48).contains(&value.len()) && !value.chars().any(char::is_control))
                    .then_some(Op::Member { field, value, add })
            }
        }
    }
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(untagged)]
pub(super) enum Value {
    Number(i64),
    Members(BTreeSet<String>),
}

#[derive(Serialize, Deserialize)]
pub(super) enum Row {
    SchemaV1(Schema),
    Data(BTreeMap<String, Value>),
}

impl Default for Row {
    fn default() -> Self {
        Self::Data(BTreeMap::new())
    }
}

impl Row {
    pub(super) fn read(self, schema: &Schema) -> BTreeMap<String, Value> {
        let Self::Data(mut values) = self else {
            unreachable!("reserved metadata key")
        };
        for (name, Object(field)) in schema {
            values.entry(name.clone()).or_insert_with(|| match field {
                Field::Set {} => Value::Members(BTreeSet::new()),
                _ => Value::Number(0),
            });
        }
        values
    }
}

#[derive(Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(super) enum Reason {
    ConditionFailed,
    BelowMin,
    AboveMax,
    SetFull,
}

#[derive(Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(super) enum Reply {
    Value(i64),
    Changed(bool),
    Rejected(Reason),
}

impl Record for Row {
    type Op = Op;
    type Reply = Reply;

    fn apply(&self, op: &Op) -> Change<Self, Reply> {
        let Self::Data(values) = self else {
            unreachable!("reserved metadata key")
        };
        if let Op::Delta {
            condition: Some(guard),
            ..
        } = op
        {
            let Value::Number(actual) = values.get(&guard.field).unwrap_or(&Value::Number(0))
            else {
                unreachable!("schema mismatch")
            };
            if *actual != guard.equals {
                return Change::Keep(Reply::Rejected(Reason::ConditionFailed));
            }
        }
        let mut next = values.clone();
        let reply = match op {
            Op::Delta {
                field,
                by,
                min,
                max,
                ..
            } => {
                let Value::Number(n) = next.entry(field.clone()).or_insert(Value::Number(0)) else {
                    unreachable!("schema mismatch")
                };
                // The sum of two JS safe integers always fits i64.
                *n += by;
                if *n < *min {
                    return Change::Keep(Reply::Rejected(Reason::BelowMin));
                }
                if *n > *max {
                    return Change::Keep(Reply::Rejected(Reason::AboveMax));
                }
                Reply::Value(*n)
            }
            Op::Assign { field, value } => {
                next.insert(field.clone(), Value::Number(*value));
                Reply::Value(*value)
            }
            Op::Member { field, value, add } => {
                let Value::Members(set) = next
                    .entry(field.clone())
                    .or_insert_with(|| Value::Members(BTreeSet::new()))
                else {
                    unreachable!("schema mismatch")
                };
                let changed = if *add {
                    set.insert(value.clone())
                } else {
                    set.remove(value)
                };
                if set.len() > SET_SIZE {
                    return Change::Keep(Reply::Rejected(Reason::SetFull));
                }
                Reply::Changed(changed)
            }
        };
        // Keep means rejection in try_all, even for a successful no-op.
        Change::Set(Self::Data(next), reply)
    }
}
