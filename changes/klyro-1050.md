---
type: feature
---
`klyro stats --cost` and the scorecard's "Token cost" section now show how large the context of your managers', workers' and triage's requests is, how often their sessions compact, and the context before and after. The table by runtime and model also weighs the tokens: cached input counts for less than new input and output for more, by the ratios of Anthropic's price list, with the cached share and the weighted spend per merged ticket. These are ratios, not prices.
