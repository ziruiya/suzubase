# Customization bridge v1 field matrix

Desktop custom JavaScript runs in the isolated sandboxed iframe and communicates with the page through the controlled, versioned bridge. This SuzuBase-specific API is not compatible with the kintone JS API; mobile custom scripts are not supported.

`window.suzubase.setField(fieldId, value)` is an input to the normal record form, not a direct API write. The form checks field editability and this matrix, then the ordinary record endpoint applies field ACLs and server-side validation. `null` clears only optional supported fields. A rejected request returns a `reason`; complex types use the stable reason `UNSUPPORTED_IN_CUSTOMIZATION_V1`.

| Field type | v1 status | Accepted value | Rejected example |
| --- | --- | --- | --- |
| `text` | Supported | string | number |
| `multiline` | Supported | string | number |
| `number` | Supported | finite number or decimal string; canonicalized and checked against `decimalPlaces` | exponent string or excess decimal places |
| `radio` | Supported | enabled option value string | unknown option |
| `checkbox` | Supported | array of enabled option values | scalar string or unknown option |
| `select` | Supported | enabled option value string | unknown option |
| `multiselect` | Supported | array of enabled option values | scalar string or unknown option |
| `date` | Supported | valid `YYYY-MM-DD` | invalid calendar date |
| `time` | Supported | valid `HH:mm` or `HH:mm:ss`; normalized with seconds | invalid hour/minute |
| `datetime` | Supported | valid ISO datetime with explicit `Z` or offset; normalized to UTC | local datetime without an offset |
| `url` | Supported | string | number |
| `phone` | Supported | string | number |
| `email` | Supported | string | number |
| `user` | Supported | user ID string | number |
| `organization` | Supported | organization ID string | number |
| `group` | Supported | group ID string | number |
| `autoNumber` | Read-only | — | any assignment |
| `calculation` | Read-only | — | any assignment |
| `attachment` | `UNSUPPORTED_IN_CUSTOMIZATION_V1` | — | any assignment |
| `richText` | `UNSUPPORTED_IN_CUSTOMIZATION_V1` | — | any assignment |
| `lookup` | `UNSUPPORTED_IN_CUSTOMIZATION_V1` | — | any assignment |
| `table` | `UNSUPPORTED_IN_CUSTOMIZATION_V1` | — | any assignment |
| `related` | `UNSUPPORTED_IN_CUSTOMIZATION_V1` | — | any assignment |
| `layout` | `UNSUPPORTED_IN_CUSTOMIZATION_V1` | — | any assignment |

This boundary does not grant field permissions or replace server validation. The browser bridge rejects values that do not match the v1 input shape; successful form submission remains subject to existing authorization and write rules.
