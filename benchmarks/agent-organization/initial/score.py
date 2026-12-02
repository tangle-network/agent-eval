"""Score frozen final answers in a private grading stage, one JSON row per line."""
from fractions import Fraction
import json
import re
import sys
import unicodedata


def exact_text(answer):
    return unicodedata.normalize('NFC', answer.replace('\r\n', '\n')).strip()


def rational(text):
    # Only recognize a bare finite integer/decimal or an explicit integer quotient.
    # Domain conditions, units, unbounded exponents and inequalities need the rubric.
    if len(text) > 2048:
        return None
    text = text.replace('−', '-')
    if re.fullmatch(r'[+-]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)', text):
        return Fraction(text)
    match = re.fullmatch(r'([+-]?[0-9]+)\s*/\s*([+-]?[0-9]+)', text)
    if not match:
        match = re.fullmatch(r'\\(?:d|t)?frac\{([+-]?[0-9]+)\}\{([+-]?[0-9]+)\}', text)
    if match and int(match[2]) != 0:
        return Fraction(int(match[1]), int(match[2]))
    return None


def score(row):
    family = row['family']
    if family not in ('grading', 'math'):
        raise ValueError('unrecognized family')
    if row['endpoint'] == 'missing':
        return None, 'missing-evidence'
    if row['endpoint'] != 'observed':
        raise ValueError('unrecognized endpoint status')
    ref, ans = row['reference'], row['answer']
    if family == 'grading':
        if type(ref) != int or ref < -1:
            raise ValueError('invalid grading reference')
        if type(ans) is str and re.fullmatch(r'(?:-1|0|[1-9][0-9]*)', ans.strip()):
            return int(ans.strip() == str(ref)), 'index'
        if type(ans) is int:
            return int(ans == ref), 'index'
        return 0, 'malformed'
    if not isinstance(ref, str) or not ref.strip():
        raise ValueError('invalid math reference')
    if not isinstance(ans, str) or not ans.strip():
        return 0, 'malformed'
    reference, answer = map(exact_text, (ref, ans))
    if reference == answer:
        return 1, 'exact'
    a, b = rational(reference), rational(answer)
    if a is not None and b is not None:
        return int(a == b), 'rational'
    return None, 'blind-rubric-required'


if __name__ == '__main__':
    for line in sys.stdin:
        row = json.loads(line)
        value, method = score(row)
        print(json.dumps({'id': row['id'], 'score': value, 'method': method}))
