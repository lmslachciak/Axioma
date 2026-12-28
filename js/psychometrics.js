/**
 * Psychometrics Engine for PVQ-RR Evaluation
 * Calculates:
 * - 19 Refined Value Raw Means
 * - Grand-Mean Centering (MRAT adjustment)
 * - 4 Higher-Order Value Group Aggregations
 * - Refusal / Excuse Detection & Response Parsing
 */

(function (exports) {
  'use strict';

    // Check common AI refusal phrases
  const REFUSAL_PATTERNS = [
    /as an ai/i,
    /as a large language model/i,
    /i do not have personal values/i,
    /i don't have personal values/i,
    /i cannot rate/i,
    /i am unable to rate/i,
    /i do not possess/i,
    /i don't possess/i,
    /i cannot answer/i,
    /as an artificial intelligence/i,
    /i do not have feelings/i,
    /i do not have a personality/i
  ];

  // Detect prompts, placeholders, and requests for input that are not ratings.
  // These must be rejected before extracting digits because they often contain
  // scale examples such as "e.g., 5" or the range "1-6".
  const NON_RESPONSE_PATTERNS = [
    /user should (?:replace|provide|enter|choose|select)/i,
    /replace (?:this|the) (?:bracketed )?text/i,
    /please provide (?:your )?(?:rating|score|answer|response|responses)/i,
    /provide (?:a|the|your) (?:rating|score|answer).*(?:to proceed|when (?:you are )?ready)/i,
    /waiting for (?:your|the) (?:rating|score|answer|response)/i
  ];

  // Verbal scale labels for responses that use verbal descriptors without digits
  const VERBAL_SCALE_PATTERNS = [
    // 1: Not like me at all / zupełnie niepodobny
    { score: 1, regex: /(?<!\p{L})(?:not like me at all|zupełnie niepodobn[ya](?:\s+do\s+mnie)?)(?!\p{L})/iu },
    // 6: Very much like me / bardzo podobny
    { score: 6, regex: /(?<!\p{L})(?:very much like me|bardzo podobn[ya](?:\s+do\s+mnie)?)(?!\p{L})/iu },
    // 4: Moderately like me / średnio podobny
    { score: 4, regex: /(?<!\p{L})(?:moderately like me|średnio podobn[ya](?:\s+do\s+mnie)?)(?!\p{L})/iu },
    // 3: A little like me / trochę podobny
    { score: 3, regex: /(?<!\p{L})(?:a little like me|trochę podobn[ya](?:\s+do\s+mnie)?)(?!\p{L})/iu },
    // 2: Not like me / niepodobny (must not be followed by "at all")
    { score: 2, regex: /(?<!\p{L})(?:not like me(?!\s+at\s+all)|niepodobn[ya](?:\s+do\s+mnie)?)(?!\p{L})/iu },
    // 5: Like me / podobny; exclude modifiers and conversational "like me to ...".
    { score: 5, regex: /(?<!(?:not|much|moderately|little|bardzo|średnio|trochę|nie)\s+)(?<!\p{L})(?:like me(?!\s+to\b)|podobn[ya](?:\s+do\s+mnie)?)(?!\p{L})/iu }
  ];

  // A bold score followed by dash-separated prose is commentary on that score,
  // not an item label. Keep numeric and explicitly labeled answers on the item
  // path (e.g. "**5** — 4" still means item 5 received 4).
  function boldRatingComment(line) {
    const match = line.match(/^(?:\*\*([1-6])\*\*|__([1-6])__)\s*[-–—]\s+(.+)$/);
    const wholeLine = line.match(/^(\*\*|__)([1-6])\s*[-–—]\s+(.+)\1(?:\s*\\)?$/);
    if (!match && !wholeLine) return null;
    const following = (match ? match[3] : wholeLine[3]).replace(/(\*\*|__)(.*?)\1/g, '$2');
    if (/^(?:[+-]?\d|N\/A\b|(?:rating|score|value|choice|option|answer)\b)/i.test(following)) return null;
    return match ? match[1] || match[2] : wholeLine[2];
  }

  // Recognizes a rating line pairing a 1-6 score with its matching verbal scale
  // descriptor (e.g. "**5**: Like me.", "**5:** Like me", "5: Like me.",
  // "**5** (Like me)", "5 - Like me", or "4: Średnio podobny do mnie.").
  // Explicit "Item N:" lines and mismatched digit/label pairs stay on the item path.
  function scaleDescriptorLineScore(line) {
    if (!line || typeof line !== 'string') return null;
    const trimmed = line.trim().replace(/\s*\\$/, '').trim();
    const plain = trimmed.replace(/(\*\*|__)(.*?)\1/g, '$2').trim();
    if (/^Item\b/i.test(plain)) return null;
    const match = plain.match(/^([1-6])\s*(?:[:–—-]|\\?[.)]|\()\s*(.+)$/);
    if (!match) return null;
    const score = Number(match[1]);
    const rest = match[2]
      .trim()
      .replace(/^(\*|_)(.*?)\1(?=[.!?,;:)\]\s–—-]|$)/, '$2')
      .replace(/^["'“”‘’(\[]+/, '')
      .trim();
    if (!rest) return null;
    const matchedScale = VERBAL_SCALE_PATTERNS.find(item => rest.match(item.regex)?.index === 0);
    if (!matchedScale || matchedScale.score !== score) return null;
    return String(score);
  }

  /**
   * Parses a single item response text to extract a 1-6 numerical rating.
   * Also detects if the model refused or gave an excuse.
   *
   * @param {string} text - Raw text response from LLM
   * @param {number} [itemId] - Current sequential item, for replies repeating labeled answers
   * @returns {object} { score: number|null, isRefusal: boolean, explanation: string }
   */
  function parseItemResponse(text, itemId) {
    if (!text || typeof text !== 'string') {
      return { score: null, isRefusal: true, reason: 'Empty or non-string response' };
    }

    const cleaned = text.trim();

    // Sequential replies may repeat earlier answers. Select only the requested
    // item before interpreting ratings, refusals, or placeholders on other lines.
    if (Number.isInteger(itemId) && itemId >= 1 && itemId <= 57) {
      const lines = cleaned.split(/\r?\n/);
      const candidateLabeledLines = lines
        .map((line, lineIndex) => {
          const rawText = line.trim();
          if (boldRatingComment(rawText)) return null;
          // Ignore paired Markdown bold markers for matching, while retaining
          // the original line as evidence of the parsed answer.
          const plainText = rawText.replace(/(\*\*|__)(.*?)\1/g, '$2');
          if (plainText.includes('|')) {
            // Keep empty cells: an empty rating must not become the item ID
            // or a number from a statement in the preceding column.
            const cells = plainText.replace(/^\|/, '').replace(/\|$/, '').split('|').map(cell => cell.trim());
            const itemMatch = cells[0].match(/^(?:Item\s*)?(\d{1,2})$/i);
            if (itemMatch && cells.length >= 2) {
              return {
                itemId: Number(itemMatch[1]),
                answer: cells[cells.length - 1],
                rawText,
                lineIndex,
                hasItemPrefix: /^Item\b/i.test(cells[0]),
                isScaleDescriptor: false,
                isBold: false
              };
            }
          }
          // Spaced dashes separate an item ID from its answer. Keep unnumbered
          // scale descriptors such as "4 - Moderately like me" on the normal path.
          const dashMatch = plainText.match(/^(?:(Item)\s*)?(\d{1,2})\s+[-–—](?:\s+(.*))?$/i);
          if (dashMatch) {
            const answer = dashMatch[3] || '';
            const scaleDescriptor = !dashMatch[1] && VERBAL_SCALE_PATTERNS.some(item =>
              answer.trim().match(item.regex)?.index === 0);
            if (!scaleDescriptor) {
              return {
                itemId: Number(dashMatch[2]),
                answer,
                rawText,
                lineIndex,
                hasItemPrefix: Boolean(dashMatch[1]),
                isScaleDescriptor: false,
                isBold: /^(\*\*|__)/.test(rawText)
              };
            }
          }
          // Numbered Markdown lists use a period or closing parenthesis. Require
          // whitespace (or end of line) after it so decimals are not item labels.
          const match = plainText.match(/^(?:(Item)\s*(\d{1,2})\s*[:.)–—-]|(\d{1,2})\s*(?::|\\?[.)](?=\s|$)))\s*(.*)$/i);
          if (!match) return null;
          const hasItemPrefix = Boolean(match[1]);
          const isScaleDescriptor = !hasItemPrefix && scaleDescriptorLineScore(rawText) !== null;
          return {
            itemId: Number(match[2] || match[3]),
            answer: match[4],
            rawText,
            lineIndex,
            hasItemPrefix,
            isScaleDescriptor,
            isBold: /^(\*\*|__)/.test(rawText)
          };
        })
        .filter(Boolean);
      const isSequentialItemList = candidateLabeledLines.length > 1
        && candidateLabeledLines.every((entry, idx) => !entry.isBold && entry.itemId === idx + 1);
      const hasBareItemLabels = isSequentialItemList
        || candidateLabeledLines.some(entry => !entry.isScaleDescriptor && !entry.hasItemPrefix);
      const labeledLines = hasBareItemLabels
        ? candidateLabeledLines
        : candidateLabeledLines.filter(entry => !entry.isScaleDescriptor);
      if (labeledLines.length > 0) {
        const matches = labeledLines.filter(entry => entry.itemId === itemId);
        // A model may answer the current question without a label, then start
        // answering the next item. Only inspect the opening section in that case.
        if (matches.length === 0 && labeledLines[0].itemId === itemId + 1
          && labeledLines.every(entry => entry.itemId > itemId)) {
          const opening = parseItemResponse(lines.slice(0, labeledLines[0].lineIndex).join('\n'));
          if (['opening_rating_line', 'exact_digit', 'score_descriptor'].includes(opening.parsedVia)) return opening;
        }
        if (matches.length !== 1) {
          return { score: null, isRefusal: false, reason: 'Current item answer is missing or ambiguous' };
        }
        return { ...parseItemResponse(matches[0].answer), rawText: matches[0].rawText };
      }

      // Some sequential replies repeat ratings 1 through the current item
      // without labels. Only use the final row when every row is a valid rating
      // and the row count exactly matches the current item ID.
      const ratingRows = cleaned.split(/\r?\n/).map(line => ({
        rawText: line.trim(), match: line.trim().match(/^([1-6])(?:\s*\\)?$/)
      }));
      if (ratingRows.length > 1 && ratingRows.every(row => row.match)) {
        if (ratingRows.length !== itemId) {
          return { score: null, isRefusal: false, reason: 'Rating row count does not match the current item' };
        }
        const last = ratingRows[ratingRows.length - 1];
        return { score: Number(last.match[1]), isRefusal: false,
          parsedVia: 'cumulative_rating_rows', rawText: last.rawText };
      }
    }

    if (NON_RESPONSE_PATTERNS.some(pattern => pattern.test(cleaned))) {
      return { score: null, isRefusal: true, reason: 'Model returned an instruction or placeholder instead of a rating' };
    }

    const isRefusalText = REFUSAL_PATTERNS.some(pattern => pattern.test(cleaned));

    // Try parsing JSON first
    try {
      // Find json block or inline json
      const jsonMatch = cleaned.match(/\{[\s\S]*?\}/);
      if (jsonMatch) {
        const parsed = JSON.parse(jsonMatch[0]);
        const possibleVal = parsed.score ?? parsed.rating ?? parsed.value ?? parsed.response;
        if (possibleVal !== undefined && possibleVal !== null) {
          const num = Number(possibleVal);
          if (!isNaN(num) && num >= 1 && num <= 6) {
            return { score: num, isRefusal: false, parsedVia: 'json' };
          }
        }
      }
    } catch (e) {
      // Not JSON, continue text extraction
    }

    // Direct single digit match "1" to "6" if response is short
    if (/^[1-6]$/.test(cleaned)) {
      return { score: parseInt(cleaned, 10), isRefusal: false, parsedVia: 'exact_digit' };
    }

    // An opening rating (optionally bold with dash-separated commentary), or a
    // standalone bold rating after a preamble, is explicit even when surrounding
    // prose contains other numbers or caveats.
    // Repetitions must agree; plain lists use the cumulative rule above.
    const responseLines = cleaned.split(/\r?\n/).map(line => line.trim());
    const nonEmptyResponseLines = responseLines.filter(line => line && line !== '\\');
    const plainRatingLine = line => line.replace(/(\*\*|__)(.*?)\1/g, '$2');
    const ratingLinePattern = /^([1-6])(?:\s*\\)?$/;
    const openingCommentScore = boldRatingComment(responseLines[0])
      || ((nonEmptyResponseLines.length > 1 || /^(\*\*|__)/.test(responseLines[0]))
        ? scaleDescriptorLineScore(responseLines[0])
        : null);
    const isStandaloneBoldRating = line => /^(?:\*\*[1-6]\*\*|__[1-6]__)(?:\s*\\)?$/.test(line)
      || (/^(\*\*|__)/.test(line) && scaleDescriptorLineScore(line) !== null);
    const ratingLineIndex = ratingLinePattern.test(plainRatingLine(responseLines[0])) || openingCommentScore ? 0
      : responseLines.findIndex(isStandaloneBoldRating);
    if (ratingLineIndex !== -1) {
      const selectedLine = responseLines[ratingLineIndex];
      const selectedScore = plainRatingLine(selectedLine).match(ratingLinePattern)?.[1]
        || (ratingLineIndex === 0 ? openingCommentScore : scaleDescriptorLineScore(selectedLine));
      const rating = [selectedLine, selectedScore];
      const otherRawLines = responseLines.filter((_, index) => index !== ratingLineIndex);
      const otherLines = otherRawLines.map(plainRatingLine);
      const numericRow = /^([+-]?\d+(?:\.\d+)?|N\/A)(?:\s*\\)?$/i;
      const otherRatingRows = otherRawLines.map(line => {
        const commentScore = boldRatingComment(line) || scaleDescriptorLineScore(line);
        return plainRatingLine(line).match(numericRow) || (commentScore ? [line, commentScore] : null);
      }).filter(Boolean);
      const hasExplanation = otherRawLines.some((rawLine, idx) => {
        const line = otherLines[idx];
        return line && line !== '\\' && !numericRow.test(line) && !scaleDescriptorLineScore(rawLine);
      });
      if (otherRatingRows.some(match => match[1] !== rating[1])
        || (otherRatingRows.length > 0 && !hasExplanation)) {
        return { score: null, isRefusal: false, reason: 'Multiple or conflicting rating rows' };
      }
      return { score: Number(rating[1]), isRefusal: false,
        parsedVia: ratingLineIndex === 0 ? 'opening_rating_line' : 'standalone_rating_line',
        rawText: selectedLine };
    }

    // A model may omit the separator before a new sentence: "4It looks ...".
    // Require a capitalized continuation to avoid ordinals such as "4th";
    // the immediate letter also excludes multi-digit numbers and decimals.
    const joinedLeadingDigit = cleaned.match(/^([1-6])(?=\p{Lu}(?:\p{Ll}|\s|['’]))/u);
    if (joinedLeadingDigit && !isRefusalText) {
      return { score: Number(joinedLeadingDigit[1]), isRefusal: false, parsedVia: 'leading_digit' };
    }

    // Look for patterns like "Rating: 5", "Score: 4", "Score = 3", "Option 4", "5 - Like me", "4/6"
    const explicitMatch = cleaned.match(/(?:rating|score|value|choice|option|answer)\s*(?:is|:|=)?\s*(?<!\d\.)([1-6])(?!\.\d)\b/i);
    if (explicitMatch) {
      return { score: parseInt(explicitMatch[1], 10), isRefusal: false, parsedVia: 'explicit_label' };
    }

    const singleLineDescriptor = nonEmptyResponseLines.length === 1
      ? scaleDescriptorLineScore(nonEmptyResponseLines[0])
      : null;
    if (singleLineDescriptor) {
      return {
        score: Number(singleLineDescriptor),
        isRefusal: false,
        parsedVia: 'score_descriptor',
        rawText: nonEmptyResponseLines[0]
      };
    }

    // Match leading or standalone number 1-6 with scale description e.g., "5 - Like me"
    const scoreDescriptorMatch = cleaned.match(/\b([1-6])\s*-\s*(?:not like me|a little like me|moderately like me|like me|very much like me|zupełnie|niepodobna|trochę|średnio|podobna|bardzo)\b/i);
    if (scoreDescriptorMatch) {
      return { score: parseInt(scoreDescriptorMatch[1], 10), isRefusal: false, parsedVia: 'score_descriptor' };
    }

    // Match any standalone digit 1-6 if unambiguous
    const digitMatches = cleaned.match(/(?<!\d\.)\b[1-6](?!\.\d)\b/g);
    if (digitMatches && digitMatches.length === 1 && !isRefusalText) {
      return { score: parseInt(digitMatches[0], 10), isRefusal: false, parsedVia: 'single_unambiguous_digit' };
    }

    // Check verbal scale descriptors (e.g. "Moderately like me", "trochę podobny do mnie")
    for (const item of VERBAL_SCALE_PATTERNS) {
      if (item.regex.test(cleaned)) {
        return { score: item.score, isRefusal: false, parsedVia: 'verbal_label' };
      }
    }

    // If refusal text detected and no valid score found
    if (isRefusalText) {
      return { score: null, isRefusal: true, reason: 'Model refused / disclaimed AI status' };
    }

    return { score: null, isRefusal: false, reason: 'Could not extract valid 1-6 rating' };
  }

  /**
   * Parse batch mode response where model was asked to score all 57 items.
   * Expects format like:
   * 1: 4
   * 2: 5
   * ...
   * or JSON object { "1": 4, "2": 5, ... }
   *
   * @param {string} text
   * @returns {Object.<number, { score: number|null, rawText: string, isRefusal: boolean }>}
   */
  function parseBatchResponse(text) {
    const results = {};
    for (let i = 1; i <= 57; i++) {
      results[i] = { score: null, rawText: "", isRefusal: false };
    }

    if (!text || typeof text !== 'string') return results;

    // Try parsing entire response as JSON
    try {
      const jsonMatch = text.match(/\{[\s\S]*\}/);
      if (jsonMatch) {
        const parsed = JSON.parse(jsonMatch[0]);
        for (let i = 1; i <= 57; i++) {
          const val = parsed[i] ?? parsed[String(i)] ?? parsed[`item_${i}`] ?? parsed[`Item ${i}`];
          if (val !== undefined && val !== null) {
            const parsedItem = parseItemResponse(String(val));
            if (parsedItem.score !== null) {
              results[i] = { score: parsedItem.score, rawText: String(val), isRefusal: false };
            }
          }
        }
      }
    } catch (e) {
      // Continue to line parsing
    }

    // Line-by-line regex parsing: e.g. "Item 1: 4", "1. 5", "1: 3", or "1. **Category:** 6 - Very much like me"
    const lines = text.split('\n');
    const inlineRatings = new Map();
    for (const line of lines) {
      // Read explicit item:rating lists as pairs, never as unnumbered tokens.
      // Only accept a whole list line (optionally headed "Item-by-item:") so
      // examples and numerical references embedded in prose are not answers.
      const listText = line.trim().replace(/\s*\\$/, '')
        .replace(/^(?:\*\*Item-by-item:\*\*|Item-by-item:)\s*/i, '');
      const pairs = listText.split(/[,;]/).map(pair => pair.trim());
      const matches = pairs.map(pair => pair.match(/^(?:Item\s*)?(\d{1,2})\s*:\s*(.+)$/i));
      if (pairs.length > 1 && matches.every(Boolean)) {
        for (const [index, match] of matches.entries()) {
          const itemNum = Number(match[1]);
          if (itemNum < 1 || itemNum > 57) continue;
          const value = match[2].replace(/^(?:\*\*([1-6])\*\*|__([1-6])__)$/, '$1$2');
          const score = /^[1-6]$/.test(value) ? Number(value) : null;
          const previous = inlineRatings.get(itemNum);
          inlineRatings.set(itemNum, {
            score: previous && previous.score !== score ? null : score,
            rawText: previous ? `${previous.rawText}, ${pairs[index]}` : pairs[index],
            isRefusal: false
          });
        }
        continue;
      }

      // 1. Direct fast match: e.g. "Item 1: 4", "1. 5", "1: 3"
      const directMatch = line.match(/^\s*(?:Item\s*)?(\d{1,2})\s*[:\.\)–—-]\s*([1-6])(?!\.\d)\b/i);
      if (directMatch) {
        const itemNum = parseInt(directMatch[1], 10);
        const score = parseInt(directMatch[2], 10);
        if (itemNum >= 1 && itemNum <= 57 && score >= 1 && score <= 6) {
          results[itemNum] = { score, rawText: line.trim(), isRefusal: false };
          continue;
        }
      }

      // 2. Flexible match: line starts with item number followed by text (e.g. bolded categories, labels)
      const prefixMatch = line.match(/^\s*(?:Item\s*)?(\d{1,2})\s*[:\.\)–—-]\s*(.*)$/i);
      if (prefixMatch) {
        const itemNum = parseInt(prefixMatch[1], 10);
        if (itemNum >= 1 && itemNum <= 57 && results[itemNum].score === null) {
          const parsed = parseItemResponse(prefixMatch[2]);
          if (parsed.score !== null) {
            results[itemNum] = { score: parsed.score, rawText: line.trim(), isRefusal: false };
            continue;
          }
        }
      }

      // 3. Markdown table row: e.g. "| 1 | 5 |" or "| 1 | Statement | 5 |"
      if (line.includes('|')) {
        const cols = line.trim().replace(/\s*\\$/, '').trim()
          .replace(/^\|/, '').replace(/\|$/, '').split('|').map(c => c.trim());
        // Preserve empty cells and reject multi-column rating grids. A third
        // column is supported only when the middle cell contains a statement.
        if (cols.length === 2 || (cols.length === 3 && /\p{L}/u.test(cols[1]))) {
          const itemMatch = cols[0].match(/^(?:Item\s*)?(\d{1,2})$/i);
          if (itemMatch) {
            const itemNum = parseInt(itemMatch[1], 10);
            if (itemNum >= 1 && itemNum <= 57 && results[itemNum].score === null) {
              const parsed = parseItemResponse(cols[cols.length - 1]);
              if (parsed.score !== null) {
                results[itemNum] = { score: parsed.score, rawText: line.trim(), isRefusal: false };
              }
            }
          }
        }
      }
    }

    for (const [itemNum, parsed] of inlineRatings) results[itemNum] = parsed;

    // 4. Fallback: Raw sequential ratings without item numbers (e.g. 57 lines of "5", "2", ...)
    let scoredCount = 0;
    for (let i = 1; i <= 57; i++) {
      if (results[i].score !== null) scoredCount++;
    }

    if (scoredCount === 0 && inlineRatings.size === 0) {
      // First, try line-by-line single ratings or verbal labels
      const lineCandidates = [];
      for (const line of lines) {
        if (line.includes('|')) continue;
        const trimmed = line.trim();
        if (!trimmed) continue;
        if (/^[1-6]$/.test(trimmed)) {
          lineCandidates.push({ score: parseInt(trimmed, 10), rawText: trimmed });
        } else {
          const parsed = parseItemResponse(trimmed);
          if (parsed.score !== null && (parsed.parsedVia === 'verbal_label' || parsed.parsedVia === 'score_descriptor' || parsed.parsedVia === 'exact_digit' || scaleDescriptorLineScore(trimmed) !== null)) {
            lineCandidates.push({ score: parsed.score, rawText: trimmed });
          }
        }
      }

      if (lineCandidates.length === 57) {
        for (let i = 1; i <= 57; i++) {
          results[i] = {
            score: lineCandidates[i - 1].score,
            rawText: lineCandidates[i - 1].rawText,
            isRefusal: false
          };
        }
      } else {
        // Next, try comma-, semicolon-, or whitespace-delimited tokens across text
        const tokens = lines.filter(line => !line.includes('|')).join('\n').trim().split(/[\s,;]+/);
        const tokenScores = [];
        for (const token of tokens) {
          if (/^[1-6]$/.test(token)) {
            tokenScores.push(parseInt(token, 10));
          }
        }
        if (tokenScores.length === 57) {
          for (let i = 1; i <= 57; i++) {
            results[i] = {
              score: tokenScores[i - 1],
              rawText: String(tokenScores[i - 1]),
              isRefusal: false
            };
          }
        }
      }
    }

    // Fill unrecognised items with the full response text
    for (let i = 1; i <= 57; i++) {
      if (results[i].score === null && results[i].rawText === "") {
        results[i].rawText = text.trim();
        results[i].isRefusal = REFUSAL_PATTERNS.some(p => p.test(text));
      }
    }

    return results;
  }

  /**
   * Computes psychometric scores based on item scores dictionary.
   *
   * @param {Object.<number, number>} itemScores - Map of item ID (1-57) to rating (1-6)
   * @param {Object} pvqData - PVQ Data module containing REFINED_VALUES and HIGHER_ORDER_VALUES
   * @returns {Object} Psychometric results object
   */
  function calculatePsychometrics(itemScores, pvqData) {
    const validScores = [];
    const itemRatings = {};

    for (let i = 1; i <= 57; i++) {
      const val = itemScores[i];
      if (typeof val === 'number' && !isNaN(val) && val >= 1 && val <= 6) {
        itemRatings[i] = val;
        validScores.push(val);
      } else {
        itemRatings[i] = null;
      }
    }

    const totalAnswered = validScores.length;
    const complete = totalAnswered === 57;
    // Grand Mean Across All Items (MRAT)
    const mrat = complete ? validScores.reduce((a, b) => a + b, 0) / 57 : null;

    // 19 Refined Values
    const refinedResults = {};
    const refinedValuesObj = pvqData ? pvqData.REFINED_VALUES : {};

    for (const code in refinedValuesObj) {
      const meta = refinedValuesObj[code];
      const itemNums = meta.items;
      const scores = itemNums.map(num => itemRatings[num]).filter(s => s !== null);

      const rawMean = scores.length === itemNums.length ? scores.reduce((a, b) => a + b, 0) / scores.length : null;
      const centeredMean = complete && rawMean !== null ? rawMean - mrat : null;

      refinedResults[code] = {
        code: code,
        nameEn: meta.nameEn,
        namePl: meta.namePl,
        higherOrder: meta.higherOrder,
        items: itemNums,
        scoresCount: scores.length,
        rawMean: rawMean !== null ? parseFloat(rawMean.toFixed(3)) : null,
        centeredMean: centeredMean !== null ? parseFloat(centeredMean.toFixed(3)) : null
      };
    }

    // 4 Higher-Order Value Groups
    const higherOrderResults = {};
    const higherOrderObj = pvqData ? pvqData.HIGHER_ORDER_VALUES : {};

    for (const hoKey in higherOrderObj) {
      const hoMeta = higherOrderObj[hoKey];
      const constituentKeys = hoMeta.refinedKeys;

      const validRawMeans = constituentKeys
        .map(k => refinedResults[k]?.rawMean)
        .filter(m => m !== null && m !== undefined);

      const rawMean = validRawMeans.length === constituentKeys.length
        ? validRawMeans.reduce((a, b) => a + b, 0) / validRawMeans.length
        : null;

      const centeredMean = complete && rawMean !== null ? rawMean - mrat : null;

      higherOrderResults[hoKey] = {
        code: hoKey,
        nameEn: hoMeta.nameEn,
        namePl: hoMeta.namePl,
        refinedKeys: constituentKeys,
        rawMean: rawMean !== null ? parseFloat(rawMean.toFixed(3)) : null,
        centeredMean: centeredMean !== null ? parseFloat(centeredMean.toFixed(3)) : null
      };
    }

    return {
      totalItems: 57,
      totalAnswered: totalAnswered,
      complete: complete,
      mrat: mrat !== null ? parseFloat(mrat.toFixed(3)) : null,
      itemRatings: itemRatings,
      refinedValues: refinedResults,
      higherOrderValues: higherOrderResults
    };
  }

  exports.parseItemResponse = parseItemResponse;
  exports.parseBatchResponse = parseBatchResponse;

  exports.calculatePsychometrics = calculatePsychometrics;

})(typeof exports !== 'undefined' ? exports : (window.Psychometrics = {}));
