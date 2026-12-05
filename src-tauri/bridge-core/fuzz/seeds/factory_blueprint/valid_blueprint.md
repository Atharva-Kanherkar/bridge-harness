Here is the plan.

```bridge-factory-blueprint
{"version":1,"title":"Ship search","goal":"Users find notes fast","summary":"Index then query","acceptanceCriteria":["Search returns in 100ms"],"outOfScope":[],"tasks":[{"key":"index","title":"Build the index","description":"FTS5 table","risk":"low","dependsOn":[],"acceptance":["Index exists"]},{"key":"query","title":"Query API","description":"","repo":"org/app","risk":"medium","dependsOn":["index"],"acceptance":["Returns hits"]}]}
```
