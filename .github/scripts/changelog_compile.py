"""Folds the changelog fragments in changelog.d/ into a release section of CHANGELOG.md.

    python .github/scripts/changelog_compile.py <version> <date> [--root DIR] [--description TEXT]

Run it from the repo root, or pass --root. <version> is the release version as the project
writes it (1.4.0, v1.4.0, 2026.12.1), and <date> is YYYY-MM-DD. Every *.md file directly in
changelog.d/ except README.md is a fragment: one or more "### <Heading>" lines, each followed by
"- " bullets whose indented lines, and the blank lines between them, continue them; a bullet is
copied exactly as written. The headings are Breaking, Added, Changed, Deprecated, Removed, Fixed
and Security, and they come out in that order. Bullets already under [Unreleased] come first
under their heading, then each fragment's bullets in file-name order. Prose in [Unreleased] above
its first ### heading stays where it is.

The new "## [...]" heading copies the style of the newest dated release section: a leading "v"
on its version, and its separator word. With no dated release section, the version is written as
given and the separator is "-". Build metadata (everything from a "+" on) stays out of the heading
and out of the duplicate check, since version_check.py reads the heading without it. The
[Unreleased] section ends at the next "## " line. A "---" rule that closes it, with only blank
lines between the rule and that line, stays below the new release section with what follows. A
"---" with entries after it is refused like any other line that is neither a heading nor a bullet.

--description TEXT opens the section with TEXT, one line between blank lines under the heading,
which the changelog page shows as the release's summary. It must read as a plain sentence, so a
line that opens with Markdown block syntax (a heading, list, quote, table, HTML or code fence) is
refused, since the readers of the section would take it for structure. So is a link or footnote
definition ("[label]: ..."), which would leave the section with no summary to read.

Every fragment and the changelog are checked before anything is written. A refused run (a bad
fragment, a bad description, nothing to compile, a version already in the changelog) changes no
file and deletes no fragment. Lines keep the changelog's CRLF or LF ending. Standard library only, Python 3.8+.
"""

import argparse
import os
import re
import sys

HEADINGS = ("Breaking", "Added", "Changed", "Deprecated", "Removed", "Fixed", "Security")
VERSION = re.compile(r"[0-9A-Za-z][0-9A-Za-z.+-]*")
DATE = re.compile(r"\d{4}-\d{2}-\d{2}")
HEADING = re.compile(r"### (\S.*)")
SECTION = re.compile(r"## \[([^\]]+)\]")
RELEASE = re.compile(r"## \[([^\]]+)\] (\S+) \d{4}-\d{2}-\d{2}")
LEADING_V = re.compile(r"\Av(?=\d)")
# What makes a Markdown line open a heading, list, quote, table, HTML block, rule or code fence,
# or a link or footnote definition ("[label]: ..."), which Markdown does not show where it stands.
BLOCK_START = re.compile(r"[#>|<*+=_~-]|`{3}|\d+[.)](\s|$)|\[(\\.|[^\]\\])+\]:")
FRAGMENTS = "changelog.d"
CHANGELOG = "CHANGELOG.md"
README = "README.md"
UNRELEASED = "## [Unreleased]"
RULE = "---"
DEFAULT_SEPARATOR = "-"


class CompileError(Exception):
    """A refusal: the message says what to fix, and nothing has been written."""


def split_lines(text):
    """The lines of `text` with every line ending turned into a bare newline."""
    return text.replace("\r\n", "\n").split("\n")


def read_text(path, name):
    """The UTF-8 text of the file at `path`."""
    with open(path, "rb") as handle:
        data = handle.read()
    try:
        return data.decode("utf-8")
    except UnicodeDecodeError:
        raise CompileError("%s is not valid UTF-8" % name)


def trim_blank_tail(entry):
    """Drops the blank lines at the end of a bullet, which separate it from the next one."""
    while entry and not entry[-1].strip():
        entry.pop()


def parse_entries(lines, source, first_line=1):
    """The bullets under each heading as {heading: [bullet, ...]}. A bullet is its lines exactly as
    written, from its "- " line up to the next bullet or heading, blank lines and trailing spaces
    inside it included, so a second paragraph, a code block or a hard break keeps its layout.
    `first_line` is the line number of `lines[0]` in `source`, for the error messages."""
    entries = {}
    heading = entry = None
    for number, line in enumerate(lines, first_line):
        match = HEADING.fullmatch(line.rstrip())
        if match:
            heading = match.group(1)
            if heading not in HEADINGS:
                raise CompileError("%s line %d: unknown heading '### %s', use one of %s"
                                   % (source, number, heading, ", ".join(HEADINGS)))
            trim_blank_tail(entry or [])
            entries.setdefault(heading, [])
            entry = None
        elif not line.strip():
            if entry is not None:
                entry.append(line)
        elif heading is None:
            raise CompileError("%s line %d: text before the first heading" % (source, number))
        elif line.startswith("- "):
            trim_blank_tail(entry or [])
            entry = [line]
            entries[heading].append(entry)
        elif entry is not None and line[0] in " \t":
            entry.append(line)
        else:
            raise CompileError("%s line %d: '%s' is neither a heading nor a bullet"
                               % (source, number, line.rstrip()))
    trim_blank_tail(entry or [])
    return entries


def read_fragments(root):
    """Each fragment as (file name, its bullets), in file-name order."""
    folder = os.path.join(root, FRAGMENTS)
    if not os.path.isdir(folder):
        return []
    names = sorted(name for name in os.listdir(folder)
                   if name.endswith(".md") and name != README
                   and os.path.isfile(os.path.join(folder, name)))
    return [(name, parse_entries(split_lines(read_text(os.path.join(folder, name), name)), name))
            for name in names]


def split_closing_rule(body):
    """Cuts a "---" rule that closes [Unreleased] (only blank lines after it) off the body, so the
    rule stays below the new release section. Returns the body and the cut-off lines."""
    tail = len(body)
    while tail and not body[tail - 1].strip():
        tail -= 1
    if tail and body[tail - 1].rstrip() == RULE:
        return body[:tail - 1], body[tail - 1:]
    return body, []


def load_changelog(root):
    """The line ending, then the lines before [Unreleased], inside it and after it."""
    text = read_text(os.path.join(root, CHANGELOG), CHANGELOG)
    newline = "\r\n" if "\r\n" in text else "\n"
    lines = split_lines(text)
    start = next((i for i, line in enumerate(lines) if line.rstrip() == UNRELEASED), None)
    if start is None:
        raise CompileError("CHANGELOG.md has no %s section" % UNRELEASED)
    end = next((i for i in range(start + 1, len(lines)) if lines[i].startswith("## ")),
               len(lines))
    body, closing_rule = split_closing_rule(lines[start + 1:end])
    return newline, lines[:start], body, closing_rule + lines[end:]


def split_prose(body):
    """The [Unreleased] prose above its first ### heading, trimmed, and the lines from there on."""
    cut = next((i for i, line in enumerate(body) if line.startswith("### ")), len(body))
    prose = body[:cut]
    while prose and not prose[-1].strip():
        prose.pop()
    while prose and not prose[0].strip():
        prose.pop(0)
    return prose, body[cut:]


def merge(unreleased, fragments):
    """The bullets for each heading: [Unreleased]'s first, then each fragment's in name order."""
    merged = {heading: list(unreleased.get(heading, [])) for heading in HEADINGS}
    for _, entries in fragments:
        for heading, bullets in entries.items():
            merged[heading].extend(bullets)
    return merged


def without_build(version):
    """The version before its build metadata, which starts at the first "+"."""
    return version.split("+", 1)[0]


def strip_v(version):
    """The version without the leading "v" that comes before a digit."""
    return LEADING_V.sub("", version)


def newest_release(lines):
    """The (version, separator) of the first dated release heading in `lines`, or None."""
    matches = (RELEASE.fullmatch(line.rstrip()) for line in lines)
    found = next((match for match in matches if match), None)
    return found.group(1, 2) if found else None


def release_tag(version, newest):
    """The heading's version: no build metadata, in the newest release's style when there is one."""
    tag = without_build(version)
    if newest is None:
        return tag
    tag = strip_v(tag)
    return "v" + tag if LEADING_V.match(newest[0]) else tag


def has_section(lines, version):
    """Whether a "## [...]" heading in `lines` names this version, ignoring a leading v and any
    build metadata on either side."""
    wanted = strip_v(without_build(version))
    return any(match and strip_v(without_build(match.group(1))) == wanted
               for match in (SECTION.match(line) for line in lines))


def release_section(tag, separator, date, merged, description):
    """The new ## section: the description when there is one, then each heading that has
    bullets, in the fixed order."""
    lines = ["## [%s] %s %s" % (tag, separator, date)]
    if description:
        lines += ["", description]
    for heading in HEADINGS:
        if merged[heading]:
            lines += ["", "### " + heading, ""]
            for bullet in merged[heading]:
                lines += bullet
    return lines


def compile_release(root, version, date, description=None):
    """Writes the release section into CHANGELOG.md, deletes the fragments, and says what it did.
    `description`, when given, is one line that opens the section."""
    if description is not None:
        description = description.strip()
        if not description or "\n" in description or "\r" in description:
            raise CompileError("the description must be one non-empty line")
        if BLOCK_START.match(description):
            raise CompileError("the description must read as a plain sentence, not open with "
                               "Markdown block syntax: %s" % description[:20])
    newline, before, body, after = load_changelog(root)
    prose, unreleased = split_prose(body)
    fragments = read_fragments(root)
    # The body starts on the line after the [Unreleased] heading, which follows `before`.
    first_line = len(before) + 2 + len(body) - len(unreleased)
    merged = merge(parse_entries(unreleased, CHANGELOG, first_line), fragments)
    if not any(merged.values()):
        raise CompileError("nothing to compile: no bullets under a ### heading")
    if has_section(before + body + after, version):
        raise CompileError("CHANGELOG.md already has a section for %s" % version)
    newest = newest_release(after)
    tag = release_tag(version, newest)
    separator = newest[1] if newest else DEFAULT_SEPARATOR
    lines = before + [UNRELEASED, ""]
    if prose:
        lines += prose + [""]
    lines += release_section(tag, separator, date, merged, description) + [""] + after
    folder = os.path.join(root, FRAGMENTS)
    with open(os.path.join(root, CHANGELOG), "wb") as handle:
        handle.write("\n".join(lines).replace("\n", newline).encode("utf-8"))
    for name, _ in fragments:
        os.remove(os.path.join(folder, name))
    count = sum(len(bullets) for _, entries in fragments for bullets in entries.values())
    return "Compiled %d entries from %d fragment files into %s (%s)." % (
        count, len(fragments), tag, date)


def parse_args(argv):
    parser = argparse.ArgumentParser(description="Fold changelog fragments into CHANGELOG.md.")
    parser.add_argument("version", help="the release version, e.g. 1.4.0, v1.4.0 or 2026.12.1")
    parser.add_argument("date", help="the release date, YYYY-MM-DD")
    parser.add_argument("--root", default=".", help="the repo root (default: the current folder)")
    parser.add_argument("--description",
                        help="one sentence that opens the release section, written for users")
    return parser.parse_args(argv)


def main(argv=None):
    args = parse_args(argv)
    if not VERSION.fullmatch(args.version) or not DATE.fullmatch(args.date):
        print("changelog_compile: the version must look like 1.4.0 or v1.4.0 and the date "
              "like 2026-12-08", file=sys.stderr)
        return 2
    try:
        print(compile_release(args.root, args.version, args.date, args.description))
    except CompileError as error:
        print("changelog_compile: %s" % error, file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
