// Fast drop-in for csv-reader 1.0.0: returns exactly csv-reader's {columns, rows, errors} for
// {text, header}, but reads the text with native scans instead of one character at a time.
//
// How it works, in outline: an unquoted field runs to the next comma, LF or CR, found by one
// native regex scan for the next of those three; a quoted field runs to its next quote, found by
// indexOf, and only the rare segments that hold a line break pay for a character walk. The slow
// paths (a stray CR, junk after a closing quote, a quote that never closes) keep the reference's
// exact error order: stray_cr as met, unterminated_quote before its re-read, quote_junk after the
// junk is read, short_row/long_row when the record ends.
//
// Semantics, matching the reference exactly:
//   - U+FEFF at the very start is dropped; a record ends at LF or CRLF; a line left with no
//     characters is no record; outside quotes a CR not followed by LF is dropped (stray_cr).
//   - A field opening with a quote runs to the next non-doubled quote ("" inside is one quote;
//     CRLF or a lone CR inside reads as LF); text after the closing quote up to the next comma or
//     line break is appended as-is (quote_junk, when the field ends); a quote that never closes
//     is literal and the text after it is re-read as unquoted (unterminated_quote). A quote
//     inside an unquoted field is literal. Fields stay strings, never trimmed or converted.
//   - columns is the first record when header is true, else null; rows are the records after it
//     (every record when header is false), each padded with "" (short_row, with fields: its
//     count) or cut (long_row, with extra: the cut fields) to the first record's width.
//   - Each error is {code, line, row} in the order met; line is the 1-based line its record
//     starts on, counting every LF, CRLF and lone CR inside quotes; row is the record's index
//     in rows, null for the header.

const COMMA = 0;
const LINE_BREAK = 1;
const END = 2;

// The next separator of an unquoted field: a comma, LF or CR. One native scan, used with an
// explicit lastIndex on every call so no state leaks between fields or cases.
const SEP = /[,\r\n]/g;

// CRLF or a lone CR inside a quoted field, each read as one LF.
const CR = /\r\n?/g;

/** csv-reader 1.0.0's answer for one case's input. */
export function run(input) {
  const text = String(input.text);
  const header = input.header === true;
  const errors = [];
  const rows = [];
  let columns = null;
  let width = -1;

  const n = text.length;
  let pos = 0; // the next character to read
  let line = 1; // the line that character is on
  if (text.charCodeAt(0) === 0xfeff) pos = 1;

  // The record being read: the line it starts on and the index in rows it takes (null: header).
  let recordLine = 1;
  let recordRow = null;

  // Reads unquoted characters from p onto `value` up to the next comma or line break, dropping
  // a CR not followed by LF (stray_cr each). Returns [value, ended, added], where added counts
  // the characters kept by this read (the initial value is not counted). Only used where the
  // fast path below cannot go: after a stray CR, after a closing quote (junk), or after a quote
  // that never closes.
  function unquotedSlow(p, value) {
    let added = 0;
    for (;;) {
      SEP.lastIndex = p;
      const m = SEP.exec(text);
      if (m === null) {
        const tail = text.slice(p);
        added += tail.length;
        pos = n;
        return [value + tail, END, added];
      }
      const i = m.index;
      const cc = text.charCodeAt(i);
      if (cc === 44) { // ','
        const seg = text.slice(p, i);
        added += seg.length;
        pos = i + 1;
        return [value + seg, COMMA, added];
      }
      if (cc === 10) { // '\n'
        const seg = text.slice(p, i);
        added += seg.length;
        pos = i + 1;
        line += 1;
        return [value + seg, LINE_BREAK, added];
      }
      // A CR: a line break when followed by LF, a stray CR otherwise.
      if (text.charCodeAt(i + 1) === 10) {
        const seg = text.slice(p, i);
        added += seg.length;
        pos = i + 2;
        line += 1;
        return [value + seg, LINE_BREAK, added];
      }
      errors.push({ code: 'stray_cr', line: recordLine, row: recordRow });
      const seg = text.slice(p, i);
      added += seg.length;
      value += seg;
      p = i + 1;
    }
  }

  for (;;) {
    // Lines with no characters are no records.
    while (pos < n) {
      const c = text.charCodeAt(pos);
      if (c === 10) { // '\n'
        pos += 1;
        line += 1;
      } else if (c === 13 && text.charCodeAt(pos + 1) === 10) { // CRLF
        pos += 2;
        line += 1;
      } else {
        break;
      }
    }
    if (pos >= n) break;

    recordLine = line;
    recordRow = header && columns === null ? null : rows.length;
    const fields = [];
    let ended;
    let lastQuoted = false;
    do {
      if (text.charCodeAt(pos) === 34) { // a field opening with a quote
        lastQuoted = true;
        const open = pos;
        const openLine = line;
        let value = '';
        pos += 1;
        let closed = false;
        for (;;) {
          const q = text.indexOf('"', pos);
          if (q === -1) break;
          if (q > pos) {
            const seg = text.slice(pos, q);
            if (seg.indexOf('\n') === -1 && seg.indexOf('\r') === -1) {
              value += seg;
            } else {
              // Each CRLF or lone CR inside quotes is one LF, and each LF, CRLF and lone CR
              // moves the line on by one.
              let breaks = 0;
              for (let k = 0; k < seg.length; k++) {
                const c = seg.charCodeAt(k);
                if (c === 10) breaks += 1;
                else if (c === 13 && seg.charCodeAt(k + 1) !== 10) breaks += 1;
              }
              line += breaks;
              value += seg.replace(CR, '\n');
            }
          }
          if (text.charCodeAt(q + 1) === 34) { // a doubled quote is one quote
            value += '"';
            pos = q + 2;
            continue;
          }
          pos = q + 1;
          closed = true;
          break;
        }
        if (!closed) {
          // The quote never closes: it is a literal character, and the text after it is
          // read again as unquoted.
          pos = open + 1;
          line = openLine;
          errors.push({ code: 'unterminated_quote', line: recordLine, row: recordRow });
          const r = unquotedSlow(pos, '"');
          fields.push(r[0]);
          ended = r[1];
        } else if (pos >= n) {
          fields.push(value);
          ended = END;
        } else {
          const c = text.charCodeAt(pos);
          if (c === 44) { // ','
            pos += 1;
            fields.push(value);
            ended = COMMA;
          } else if (c === 10) { // '\n'
            pos += 1;
            line += 1;
            fields.push(value);
            ended = LINE_BREAK;
          } else if (c === 13 && text.charCodeAt(pos + 1) === 10) { // CRLF
            pos += 2;
            line += 1;
            fields.push(value);
            ended = LINE_BREAK;
          } else {
            // What follows the closing quote is appended as it stands, up to the next
            // comma or line break.
            const r = unquotedSlow(pos, value);
            if (r[2] > 0) errors.push({ code: 'quote_junk', line: recordLine, row: recordRow });
            fields.push(r[0]);
            ended = r[1];
          }
        }
      } else {
        lastQuoted = false;
        SEP.lastIndex = pos;
        const m = SEP.exec(text);
        if (m === null) {
          fields.push(text.slice(pos));
          pos = n;
          ended = END;
        } else {
          const i = m.index;
          const cc = text.charCodeAt(i);
          if (cc === 44) { // ','
            fields.push(text.slice(pos, i));
            pos = i + 1;
            ended = COMMA;
          } else if (cc === 10) { // '\n'
            fields.push(text.slice(pos, i));
            pos = i + 1;
            line += 1;
            ended = LINE_BREAK;
          } else if (text.charCodeAt(i + 1) === 10) { // CRLF
            fields.push(text.slice(pos, i));
            pos = i + 2;
            line += 1;
            ended = LINE_BREAK;
          } else {
            // A stray CR: drop it with its error and carry on as unquoted.
            errors.push({ code: 'stray_cr', line: recordLine, row: recordRow });
            const r = unquotedSlow(i + 1, text.slice(pos, i));
            fields.push(r[0]);
            ended = r[1];
          }
        }
      }
    } while (ended === COMMA);

    // A line that held only stray CRs is left with no characters: no record (its stray_cr
    // errors stay).
    if (fields.length === 1 && fields[0] === '' && !lastQuoted) continue;

    if (width < 0) width = fields.length;
    if (header && columns === null) {
      columns = fields;
      continue;
    }
    if (fields.length < width) {
      errors.push({ code: 'short_row', line: recordLine, row: recordRow, fields: fields.length });
      while (fields.length < width) fields.push('');
    } else if (fields.length > width) {
      errors.push({ code: 'long_row', line: recordLine, row: recordRow, extra: fields.splice(width) });
    }
    rows.push(fields);
  }
  return { columns: header ? (columns ?? []) : null, rows, errors };
}
