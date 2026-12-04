//! Deterministic price estimates with provenance.
//!
//! A harness that reports a cost wins; otherwise rein multiplies tokens by a
//! versioned per-model table. An unknown model is **unpriced** (zero, with
//! [`CostSource::Unknown`]), never silently treated as free.

use std::collections::BTreeMap;

use rein_protocol::CostSource;

/// Per-million-token prices in millionths of a US dollar.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct ModelPrice {
    /// Prompt tokens, including cached input.
    pub input_per_million: u64,
    /// Completion tokens.
    pub output_per_million: u64,
    /// Cached read input tokens.
    pub cached_read_per_million: u64,
    /// Cached creation (write) input tokens.
    pub cached_creation_per_million: u64,
}

/// Version recorded on a row priced from a custom price.
pub const CUSTOM_PRICE_TABLE: &str = "custom";

/// Input tokens assumed per output token for a proxy call, whose performance
/// report names only the output. Used when the row is stored and again when a
/// custom price reprices it, so both price the same request.
pub const PROXY_INPUT_PER_OUTPUT: u64 = 3;

impl ModelPrice {
    /// The rate a person set, with an unset cache rate at the input rate.
    pub fn from_override(price: &rein_protocol::ModelPriceOverride) -> Self {
        Self {
            input_per_million: price.input_per_million,
            output_per_million: price.output_per_million,
            cached_read_per_million: price
                .cache_read_per_million
                .unwrap_or(price.input_per_million),
            cached_creation_per_million: price
                .cache_write_per_million
                .unwrap_or(price.input_per_million),
        }
    }

    /// The same rates as the wire shape the price editor shows.
    pub fn to_override(&self) -> rein_protocol::ModelPriceOverride {
        rein_protocol::ModelPriceOverride {
            input_per_million: self.input_per_million,
            output_per_million: self.output_per_million,
            cache_read_per_million: Some(self.cached_read_per_million),
            cache_write_per_million: Some(self.cached_creation_per_million),
        }
    }
}

/// A versioned price table.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PriceTable {
    version: String,
    entries: BTreeMap<String, ModelPrice>,
    /// Prefixes are matched longest-first, so `claude-opus` beats `claude`.
    prefixes: Vec<(String, ModelPrice)>,
    /// Prices the person set, by exact model id. They beat every other entry
    /// and a harness-reported cost.
    custom: BTreeMap<String, ModelPrice>,
}

impl Default for PriceTable {
    fn default() -> Self {
        Self::builtin()
    }
}

impl PriceTable {
    /// An empty table. Every estimate is [`CostSource::Unknown`].
    pub fn empty(version: impl Into<String>) -> Self {
        Self {
            version: version.into(),
            entries: BTreeMap::new(),
            prefixes: Vec::new(),
            custom: BTreeMap::new(),
        }
    }

    /// This table with the person's prices on top, replacing any set before.
    pub fn with_custom(
        &self,
        overrides: &BTreeMap<String, rein_protocol::ModelPriceOverride>,
    ) -> Self {
        let mut table = self.clone();
        table.custom = overrides
            .iter()
            .map(|(model, price)| (model.trim().to_owned(), ModelPrice::from_override(price)))
            .collect();
        table
    }

    /// This table without the person's prices.
    pub fn without_custom(&self) -> Self {
        Self {
            custom: BTreeMap::new(),
            ..self.clone()
        }
    }

    /// The person's price for `model`, when they set one.
    pub fn custom_price(&self, model: &str) -> Option<&ModelPrice> {
        self.custom.get(model.trim())
    }

    /// What the table charges for `model` without the person's prices.
    pub fn builtin_price(&self, model: &str) -> Option<&ModelPrice> {
        if let Some(price) = self.entries.get(model) {
            return Some(price);
        }
        self.prefixes
            .iter()
            .find(|(prefix, _)| model.starts_with(prefix.as_str()))
            .map(|(_, price)| price)
    }

    /// The table rein ships, with a small set of list prices.
    ///
    /// These are estimates for the user's own dashboard; the harness-reported
    /// cost is the system of record when it exists.
    pub fn builtin() -> Self {
        let mut table = Self::empty("rein-list-2026-11");
        table.insert_prefix(
            "claude-opus",
            ModelPrice {
                input_per_million: 15_000_000,
                output_per_million: 75_000_000,
                cached_read_per_million: 1_500_000,
                cached_creation_per_million: 18_750_000,
            },
        );
        table.insert_prefix(
            "claude-sonnet",
            ModelPrice {
                input_per_million: 3_000_000,
                output_per_million: 15_000_000,
                cached_read_per_million: 300_000,
                cached_creation_per_million: 3_750_000,
            },
        );
        table.insert_prefix(
            "claude-haiku",
            ModelPrice {
                input_per_million: 800_000,
                output_per_million: 4_000_000,
                cached_read_per_million: 80_000,
                cached_creation_per_million: 1_000_000,
            },
        );
        table.insert_prefix(
            "gpt-5",
            ModelPrice {
                input_per_million: 1_250_000,
                output_per_million: 10_000_000,
                cached_read_per_million: 125_000,
                cached_creation_per_million: 1_250_000,
            },
        );
        table.insert_prefix(
            "gpt-4",
            ModelPrice {
                input_per_million: 2_500_000,
                output_per_million: 10_000_000,
                cached_read_per_million: 1_250_000,
                cached_creation_per_million: 2_500_000,
            },
        );
        table.insert_prefix(
            "gemini",
            ModelPrice {
                input_per_million: 1_250_000,
                output_per_million: 5_000_000,
                cached_read_per_million: 312_500,
                cached_creation_per_million: 1_250_000,
            },
        );
        table
    }

    /// Table version recorded on every estimated row.
    pub fn version(&self) -> &str {
        &self.version
    }

    /// The person's price, then an exact model entry, then the longest
    /// matching prefix.
    pub fn price_for(&self, model: &str) -> Option<&ModelPrice> {
        self.custom_price(model)
            .or_else(|| self.builtin_price(model))
    }

    /// Adds an exact model entry.
    pub fn insert(&mut self, model: impl Into<String>, price: ModelPrice) {
        self.entries.insert(model.into(), price);
    }

    /// Adds a prefix fallback.
    pub fn insert_prefix(&mut self, prefix: impl Into<String>, price: ModelPrice) {
        let prefix = prefix.into();
        self.prefixes.push((prefix.clone(), price));
        self.prefixes
            .sort_by_key(|left| std::cmp::Reverse(left.0.len()));
    }

    /// Estimates a turn's cost from its normalized counters.
    pub fn estimate(
        &self,
        model: &str,
        input_tokens: u64,
        output_tokens: u64,
        cached_read_tokens: u64,
        cached_creation_tokens: u64,
    ) -> CostEstimate {
        let custom = self.custom_price(model).is_some();
        let Some(price) = self.price_for(model) else {
            return CostEstimate {
                cost_micros: 0,
                source: CostSource::Unknown,
                price_table: None,
            };
        };
        // `input_tokens` includes cached input. Price the non-cached remainder
        // at the input rate and the cached parts at their own rates.
        let plain_input = input_tokens
            .saturating_sub(cached_read_tokens)
            .saturating_sub(cached_creation_tokens);
        let cost = tokens_at(plain_input, price.input_per_million)
            .saturating_add(tokens_at(output_tokens, price.output_per_million))
            .saturating_add(tokens_at(cached_read_tokens, price.cached_read_per_million))
            .saturating_add(tokens_at(
                cached_creation_tokens,
                price.cached_creation_per_million,
            ));
        CostEstimate {
            cost_micros: cost,
            source: CostSource::PriceTable,
            price_table: Some(if custom {
                CUSTOM_PRICE_TABLE.to_owned()
            } else {
                self.version.clone()
            }),
        }
    }
}

fn tokens_at(tokens: u64, micros_per_million: u64) -> u64 {
    // tokens * micros / 1_000_000, rounded down. u128 avoids overflow on large
    // cached-context turns while staying exact.
    ((u128::from(tokens) * u128::from(micros_per_million)) / 1_000_000) as u64
}

/// A cost number and where it came from.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CostEstimate {
    /// Cost in millionths of a US dollar.
    pub cost_micros: u64,
    /// Provenance.
    pub source: CostSource,
    /// Price-table version for [`CostSource::PriceTable`].
    pub price_table: Option<String>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn exact_and_prefix_lookup_are_deterministic() {
        let table = PriceTable::builtin();
        assert!(table.price_for("claude-opus-5-5").is_some());
        assert!(table.price_for("claude-sonnet-5-5").is_some());
        assert!(table.price_for("unknown-model").is_none());
    }

    #[test]
    fn estimates_price_cached_and_plain_input_separately() {
        let table = PriceTable::builtin();
        let estimate = table.estimate("claude-sonnet", 1_000_000, 100_000, 400_000, 100_000);
        // 500k plain * $3/M + 100k out * $15/M + 400k read * $0.30/M
        // + 100k creation * $3.75/M = 1.5 + 1.5 + 0.12 + 0.375 = 3.495 USD.
        assert_eq!(estimate.cost_micros, 3_495_000);
        assert_eq!(estimate.source, CostSource::PriceTable);
        assert_eq!(estimate.price_table.as_deref(), Some(table.version()));
    }

    #[test]
    fn a_custom_price_beats_the_builtin_table_and_blank_cache_rates_cost_input() {
        let mut overrides = BTreeMap::new();
        overrides.insert(
            "claude-sonnet-5-5".to_owned(),
            rein_protocol::ModelPriceOverride {
                input_per_million: 2_000_000,
                output_per_million: 10_000_000,
                cache_read_per_million: Some(0),
                cache_write_per_million: None,
            },
        );
        let table = PriceTable::builtin().with_custom(&overrides);
        // 500k plain * $2/M + 100k out * $10/M + 400k read free
        // + 100k creation at the input rate ($2/M) = 1 + 1 + 0 + 0.2 = 2.2 USD.
        let estimate = table.estimate("claude-sonnet-5-5", 1_000_000, 100_000, 400_000, 100_000);
        assert_eq!(estimate.cost_micros, 2_200_000);
        assert_eq!(estimate.price_table.as_deref(), Some(CUSTOM_PRICE_TABLE));
        // Another model of the same family keeps the built-in prefix price.
        let other = table.estimate("claude-sonnet-4", 1_000_000, 100_000, 400_000, 100_000);
        assert_eq!(other.cost_micros, 3_495_000);
        assert_eq!(other.price_table.as_deref(), Some(table.version()));
    }

    #[test]
    fn a_custom_price_prices_a_model_the_table_does_not_know() {
        let mut overrides = BTreeMap::new();
        overrides.insert(
            "opencode-go/deepseek-v4.1-flash".to_owned(),
            rein_protocol::ModelPriceOverride {
                input_per_million: 300_000,
                output_per_million: 1_200_000,
                cache_read_per_million: None,
                cache_write_per_million: None,
            },
        );
        let table = PriceTable::builtin().with_custom(&overrides);
        let estimate = table.estimate(
            "opencode-go/deepseek-v4.1-flash",
            1_000_000,
            1_000_000,
            0,
            0,
        );
        assert_eq!(estimate.cost_micros, 1_500_000);
        assert_eq!(estimate.source, CostSource::PriceTable);
    }

    #[test]
    fn an_unknown_model_is_unpriced_not_free() {
        let estimate = PriceTable::builtin().estimate("mystery", 10, 10, 0, 0);
        assert_eq!(estimate.cost_micros, 0);
        assert_eq!(estimate.source, CostSource::Unknown);
    }
}
