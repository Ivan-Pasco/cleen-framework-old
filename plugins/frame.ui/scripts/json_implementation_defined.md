# JSON implementation-defined cases

A copy of the compiler's `tests/cln/stdlib/json/implementation-defined.md`
(clean-language-compiler-old): the browser runtimes give the same outcome
and code as clean-server for every `i_` file. `test_json_conformance.mjs`
reads the outcome column. Change it only together with the compiler's copy.

RFC 8259 leaves some inputs to the implementation. JSONTestSuite marks them
with the `i_` prefix. Clean decides each one here, the same on every host
(decision STD-50). `tests/json_conformance.rs` in the compiler and
`tests/json_conformance.rs` in clean-server read the outcome column. A host
that parses one of these files differently fails CI, so a change to an
outcome is a decision recorded in this file in the same commit.

The corpus is JSONTestSuite at commit
`1ef36fa01286573e846ac449e8683f8833c5b26a`
(`tests/conformance/json/JSONTestSuite/`).

Outcome `accept` means `json.textToData` returns a value. Outcome `reject`
means it raises with the code in the code column.

## Numbers

| File | Outcome | Code | Reason |
|------|---------|------|--------|
| i_number_double_huge_neg_exp.json | accept | | `123.456e-789` is below the smallest 64-bit float; it reads as `0.0`, the nearest value. |
| i_number_huge_exp.json | reject | RUN007 | The exponent makes the value larger than any 64-bit float. `number` has no infinity from JSON, so the text has no value. |
| i_number_neg_int_huge_exp.json | reject | RUN007 | `-1e+9999` is out of the 64-bit float range (same rule as above). |
| i_number_pos_double_huge_exp.json | reject | RUN007 | `1.5e+9999` is out of the 64-bit float range. |
| i_number_real_neg_overflow.json | reject | RUN007 | `-123123e100000` is out of the 64-bit float range. |
| i_number_real_pos_overflow.json | reject | RUN007 | `123123e100000` is out of the 64-bit float range. |
| i_number_real_underflow.json | accept | | `123e-10000000` underflows to `0.0`, the nearest value. Underflow loses only precision, not range. |
| i_number_too_big_neg_int.json | accept | | An integer past 64 bits reads as a `number` (nearest 64-bit float), like any other number JSON gives. |
| i_number_too_big_pos_int.json | accept | | Same rule: an integer past 64 bits reads as the nearest `number`. |
| i_number_very_big_negative_int.json | accept | | Same rule: an integer past 64 bits reads as the nearest `number`. |

## Strings and text encoding

A Clean `string` is UTF-8 text. A JSON text whose bytes are not UTF-8, or
whose `\u` escapes do not form a Unicode scalar value, has no string to give,
so it is rejected with RUN008.

| File | Outcome | Code | Reason |
|------|---------|------|--------|
| i_object_key_lone_2nd_surrogate.json | reject | RUN008 | A lone low surrogate escape is not a character. |
| i_string_1st_surrogate_but_2nd_missing.json | reject | RUN008 | A high surrogate escape with no low surrogate is not a character. |
| i_string_1st_valid_surrogate_2nd_invalid.json | reject | RUN008 | The second escape is not a low surrogate, so the pair is not a character. |
| i_string_UTF-16LE_with_BOM.json | reject | RUN008 | The text is UTF-16, not UTF-8. |
| i_string_UTF-8_invalid_sequence.json | reject | RUN008 | The bytes are not valid UTF-8. |
| i_string_UTF8_surrogate_U+D800.json | reject | RUN008 | UTF-8 bytes for a surrogate code point are not valid UTF-8. |
| i_string_incomplete_surrogate_and_escape_valid.json | reject | RUN008 | A high surrogate escape followed by `\n` is not a character. |
| i_string_incomplete_surrogate_pair.json | reject | RUN008 | A high surrogate followed by plain text is not a character. |
| i_string_incomplete_surrogates_escape_valid.json | reject | RUN008 | Two high surrogates in a row are not a character. |
| i_string_invalid_lonely_surrogate.json | reject | RUN008 | A lone surrogate escape is not a character. |
| i_string_invalid_surrogate.json | reject | RUN008 | The escape after the high surrogate is not a low surrogate. |
| i_string_invalid_utf-8.json | reject | RUN008 | The bytes are not valid UTF-8. |
| i_string_inverted_surrogates_U+1D11E.json | reject | RUN008 | Low then high surrogate is not a character. |
| i_string_iso_latin_1.json | reject | RUN008 | The text is ISO-8859-1, not UTF-8. |
| i_string_lone_second_surrogate.json | reject | RUN008 | A lone low surrogate escape is not a character. |
| i_string_lone_utf8_continuation_byte.json | reject | RUN008 | A continuation byte with no lead byte is not valid UTF-8. |
| i_string_not_in_unicode_range.json | reject | RUN008 | The bytes encode a code point above U+10FFFF. |
| i_string_overlong_sequence_2_bytes.json | reject | RUN008 | Overlong UTF-8 is not valid UTF-8. |
| i_string_overlong_sequence_6_bytes.json | reject | RUN008 | Overlong UTF-8 is not valid UTF-8. |
| i_string_overlong_sequence_6_bytes_null.json | reject | RUN008 | Overlong UTF-8 is not valid UTF-8. |
| i_string_truncated-utf-8.json | reject | RUN008 | The UTF-8 sequence is cut short. |
| i_string_utf16BE_no_BOM.json | reject | RUN008 | The text is UTF-16, not UTF-8. |
| i_string_utf16LE_no_BOM.json | reject | RUN008 | The text is UTF-16, not UTF-8. |

## Structure

| File | Outcome | Code | Reason |
|------|---------|------|--------|
| i_structure_500_nested_arrays.json | accept | | 500 levels is within the 1000-level limit (decision STD-43). |
| i_structure_UTF-8_BOM_empty_object.json | reject | RUN006 | A JSON text starts with a value. A byte order mark is not part of JSON (RFC 8259 section 8.1: implementations must not add one), so the text is malformed. |
