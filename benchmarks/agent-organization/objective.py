"""Conservative, outcome-blind answer-key classes and deterministic pilot scoring."""
import re
from fractions import Fraction
from unicodedata import normalize

CATEGORIES = {'yes','no','true','false',r'\infty',r'-\infty',r'\varnothing',r'\emptyset'}


def bare(text):
    text = normalize('NFC', text).strip()
    for left, right in [(r'\[', r'\]'), (r'\(', r'\)'), ('$$','$$'), ('$','$')]:
        if text.startswith(left) and text.endswith(right) and len(text)>len(left)+len(right):
            text=text[len(left):-len(right)].strip()
            break
    if text.startswith(r'\displaystyle '):
        text=text.removeprefix(r'\displaystyle ').strip()
    boxed = re.fullmatch(r'\\boxed\s*\{([^{}]*)\}', text)
    return (boxed[1].strip() if boxed else text).replace('−','-')


def value(text):
    if not isinstance(text,str) or len(text)>2048:
        return None
    text=bare(text)
    if re.fullmatch(r'[+-]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)',text):
        return Fraction(text)
    f=re.fullmatch(r'([+-]?)(?:\\(?:d|t)?frac\{([+-]?[0-9]+)\}\{([+-]?[0-9]+)\})',text)
    if f and int(f[3]):
        return (-1 if f[1]=='-' else 1)*Fraction(int(f[2]),int(f[3]))
    f=re.fullmatch(r'([+-]?[0-9]+)\s*/\s*([+-]?[0-9]+)',text)
    if f and int(f[2]):
        return Fraction(int(f[1]),int(f[2]))
    if text.casefold() in CATEGORIES:
        return text.casefold()
    return None


def kind(reference):
    v=value(reference)
    return 'numeric' if isinstance(v,Fraction) else 'literal' if v is not None else 'adjudication'


def score(reference, answer):
    expected=value(reference)
    if expected is None:
        raise ValueError('reference is outside the objective stratum')
    return int(value(answer)==expected)
