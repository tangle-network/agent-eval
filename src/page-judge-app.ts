/**
 * The built-in rubric `app`: what makes the pages good on which people follow, read and steer work in progress, such as
 * the work of agents, builds or jobs. A page takes the lines that fit its job. See docs/page-judge.md.
 */
import type { Break } from './page-judge-breaks'
import type { Fact } from './page-judge-probe'
import type { Dimension } from './page-judge-rubric'

/** One line: the fault of its broken copy, what it asks, what a 2 and a 9 look like, and for a program the fact and its values there. */
const line = (
  broken: Break,
  asks: string,
  at2: string,
  at9: string,
  measured?: [fact: Fact, at2: number, at9: number],
): Dimension => ({
  asks,
  at2,
  at9,
  broken,
  ...(measured ? { measured: { fact: measured[0], at2: measured[1], at9: measured[2] } } : {}),
})

export const APP: { readers: Record<string, string>; dimensions: Record<string, Dimension> } = {
  readers: {
    visitor:
      'You have never used this. Somebody sent you a link. You have one minute to understand what you are looking at and what you can do here.',
    designer:
      'You design tools that people keep open all day. You look at what leads the eye, at order, type, space, colour and depth, and at whether like things look alike.',
    engineer:
      'You build interfaces. You look for what is unfinished: text that is cut, raw or not formatted, columns that do not fill their place, uneven gaps, sizes and states that do not match, code that cannot be read.',
    runner:
      'You run twenty agents at once and have this open all day. You want to see who is stuck and what came out, and to get to any of them in one press.',
    careful:
      'You have tired eyes, use a keyboard and often a phone. You look for small or pale text, crowded targets, meaning carried by colour alone, and states one could misread.',
  },
  dimensions: {
    // The speed of each press.
    reacts: line(
      'slow',
      'Seconds until the page answers a press, the slowest of the presses named for it.',
      'Nothing changes for 0.4 seconds.',
      'It answers within 0.08 seconds.',
      ['reacts', 0.4, 0.08],
    ),
    first_time: line(
      'slow',
      'Seconds until what was pressed for stands there the first time, the slowest of those presses.',
      'Two seconds.',
      '0.3 seconds.',
      ['first_time', 2, 0.3],
    ),
    again: line(
      'slow',
      'Seconds until it stands there the second time, the slowest of those presses.',
      'One second.',
      'A tenth of a second.',
      ['again', 1, 0.1],
    ),
    speed: line(
      'late',
      'Seconds until the real content stands there, on a quiet computer and a first visit.',
      'Five seconds.',
      'One second.',
      ['seconds', 5, 1],
    ),
    stand_ins: line(
      'late',
      'Placeholders one sees on the way to what was pressed for.',
      'Three, one after another.',
      'One at most.',
      ['stand_ins', 3, 1],
    ),
    steady: line(
      'late',
      'Nothing jumps while it opens.',
      'Things jump two and a half times as far as browsers allow.',
      'Nothing moves that one can see.',
      ['shift', 0.25, 0.02],
    ),
    dead: line(
      'slow',
      'What looks like a control does something.',
      'One in five does nothing.',
      'One in fifty.',
      ['dead', 0.2, 0.02],
    ),

    // Finding one's way.
    at_once: line(
      'talk',
      'The answers to the questions above stand on the first screen.',
      'The first screen is mostly something else: a file, a notice, empty shapes. One must open other places to learn what has come out or who is at work.',
      'Five seconds on the first screen are enough to know what this is, whether it runs, what has come out and who does what.',
    ),
    clicks: line(
      'talk',
      'How many presses each answer is away.',
      'Two and a half presses on average.',
      'Nearly every answer without a press, the rest with one.',
      ['presses', 2.5, 0.2],
    ),
    names: line(
      'nameless',
      'One can tell what can be pressed, and what it will do, before pressing it.',
      'Signs without words, names that could mean two things, and text that turns out to be a button.',
      'Every control looks like one, and its name says what will happen.',
    ),
    place: line(
      'nameless',
      'One sees where one is and how to get back.',
      'Nothing marks which view, worker or file is open, and no way back is in sight.',
      'What is open is marked in its list and named at the top, and the way back stands beside it.',
    ),

    // Words.
    words: line(
      'talk',
      'The words say what happened in the work, in the plain words of the reader.',
      'It speaks of its own records: when something was read, what is missing, file names, labels that repeat.',
      'Each line is a fact about the work that only this page could say. The title names the work or its result.',
    ),
    once: line(
      'talk',
      'Each fact and each control stands there once.',
      'The same fact or control stands on the screen three times or more.',
      'Nothing is said twice, and no control has a twin.',
    ),
    raw_marks: line(
      'raw',
      'Nothing stands there that only a machine reads.',
      'Eight raw marks on a screen: brackets with addresses, asterisks, long identifiers, commands as they were sent.',
      'None.',
      ['raw_marks', 8, 0],
    ),

    // Type.
    leads: line(
      'flat',
      'The most important thing is the first thing one reads, and lesser things look lesser.',
      'Everything has nearly the same size, weight and grey, or the largest words belong to something unimportant.',
      'One thing leads: the result, or the state while there is none. A second and a third rank follow without thinking.',
    ),
    body_size: line('tiny', 'Most words are large enough to read.', '12 px.', '16 px.', [
      'body_size',
      12,
      16,
    ]),
    few_sizes: line(
      'scattered',
      'Text comes in few sizes.',
      'Nine sizes on one screen.',
      'Three.',
      ['text_sizes', 9, 3],
    ),

    // Colour and depth.
    depth: line(
      'plain',
      'The parts of the page lie apart by tone.',
      'Everything lies on one plane, or everything has a line around it.',
      'List, work, tile and field each lie on a step of their own, the same everywhere.',
    ),
    grey_steps: line(
      'plain',
      'Strong and faint words differ in contrast.',
      'The strongest have 1.3 times the contrast of the faintest.',
      '3.5 times.',
      ['grey_steps', 1.3, 3.5],
    ),
    colour: line(
      'plain',
      'Colour tells something.',
      'One grey, or colours that say nothing.',
      'Each colour means one thing, such as a state, a kind or a person, and a word or sign says it too.',
    ),

    // Icons, and like things alike.
    icons: line(
      'bare',
      'Signs help to find things before one reads.',
      'Rows of different things without a sign, or signs that look alike.',
      'Each kind of step, file and place has its own sign, in one style.',
    ),
    icon_sizes: line(
      'mismatched',
      'Icons come in few sizes.',
      'Seven sizes on one screen.',
      'Three.',
      ['icon_sizes', 7, 3],
    ),
    alike: line(
      'mismatched',
      'The same thing looks the same everywhere on the screen.',
      'What is chosen, a face, a heading or a button is drawn in three ways or more.',
      'One way each.',
    ),

    // Layout and width.
    lined_up: line(
      'scattered',
      'What is written lines up.',
      'Six of ten things written on the screen share a side with nothing else.',
      'One of ten does.',
      ['alone', 0.6, 0.1],
    ),
    spacing: line(
      'scattered',
      'Gaps repeat and come from one scale.',
      'Six of ten gaps are on no 4 px step.',
      'One of ten is not.',
      ['off_grid', 0.6, 0.1],
    ),
    width_used: line(
      'narrow',
      'What a panel holds uses its width.',
      'It reaches across 45% of the panel.',
      '90%.',
      ['width_used', 0.45, 0.9],
    ),
    cut_off: line(
      'clipped',
      'Nothing is cut short.',
      'Ten texts on one screen are cut before their end.',
      'None, or one.',
      ['cut_texts', 10, 1],
    ),
    own_rules: line(
      'clipped',
      "The app's own checks of its layout find nothing.",
      'Twelve faults on one screen: a control cut or squeezed, a page that scrolls sideways, a field darker than its panel.',
      'None.',
      ['own_rules', 12, 0],
    ),
    density: line(
      'inflated',
      'The screen holds much that is useful, and stays calm.',
      'A handful of useful facts. The rest is empty, controls, frames or the same thing again.',
      'Twenty workers or results can be compared at a glance, and nothing crowds.',
    ),
    made: line(
      'decorated',
      'Somebody decided how this looks. It has none of the habits of a page a machine made.',
      'Cards in cards, dashed empty boxes, pills, dots and icons that mean nothing, gradients, glow, a heading over every part, everything centred.',
      'Nothing is there for looks alone. Shape and colour come from the work itself and would fit no other product.',
    ),

    // Files, code and formatting.
    code_read: line(
      'raw',
      'Code, data and changes can be read as they stand.',
      'One grey line that runs out of the window, or lines without order.',
      'Set in lines with their indent, coloured, numbered; long ones wrap; a change shows what went and what came.',
    ),
    document: line(
      'raw',
      'A document reads like a page.',
      'Raw marks, headings that look like text, a thin strip or lines across the whole window.',
      'Headings, lists, tables, pictures and links look like what they are, in lines of 60 to 90 letters.',
    ),
    tree: line(
      'raw',
      'Folders and files can be told apart and searched by eye.',
      'A flat column of names, cut short, with no sign of what is a folder and what is open.',
      'Levels, a sign for each kind, whole names, and the open file marked.',
    ),

    // A terminal.
    screen_fills: line('narrow', "A terminal's screen fills its tile.", 'Half of it.', '95%.', [
      'screen_fills',
      0.5,
      0.95,
    ]),
    screen_read: line(
      'raw',
      'A terminal can be read where it stands.',
      'Lines cut at the side, tiny or mixed letters, one grey block.',
      "Whole lines at reading size, the program's own colours, the newest line in sight.",
    ),

    // A team, its board and its graph.
    workers: line(
      'talk',
      'One can tell those who do the work apart, and see what each is at and what it runs on: for agents the model, for machines the system.',
      'A number, or faces without names. What they run on is not said, or stands only behind a press.',
      'Each has a name, a state, its own last words or result, and a mark for what it runs on, in one row.',
    ),
    needs_me: line(
      'talk',
      'Who needs the reader, and who is stuck, stands out.',
      'All look the same, and one must open each to find out.',
      'Whoever waits for the reader or is stuck comes first and says for what.',
    ),
    relations: line(
      'bare',
      'One sees who started whom and who waits for whom.',
      'Loose tiles, or lines that cross and lead nowhere.',
      'Each line has a start, an end and a meaning, and the whole fits the window.',
    ),
    posts: line(
      'talk',
      'A post says who wrote it, what is new and how it went on.',
      'Pieces of text without author, kind or order.',
      'Author, the news in the first sentence, kind and state, and the answers under it.',
    ),

    // The page of one worker.
    steps: line(
      'raw',
      'What a worker did reads as a list of steps.',
      'Raw commands, or "ran a command" again and again.',
      'One row for each step: its kind, what it was for, what came out and when. Failures are marked.',
    ),

    // States.
    opening: line(
      'late',
      'What one sees while it opens.',
      'An empty page, or grey shapes that look like another page, then everything jumps into place.',
      'The frame and the name are there at once, what was known last time stands in its place, and new things arrive without moving the rest.',
    ),
    honest: line(
      'talk',
      'What it says about its state is one clear statement, true, and not said again.',
      'Several statements about the state that disagree, or a result shown as sure that nobody checked, or a page that looks finished while it is not.',
      'One state, one time, in one place. What is unknown or unchecked is said once, in a word.',
    ),
    trouble: line(
      'talk',
      'When something is empty, failed or asleep, the page says what is known and what one can do.',
      "A blank panel or a machine's message, and what was known is gone.",
      'What was known stays with its time, one plain sentence says what happened, and one control helps.',
    ),

    // Keyboard, contrast and phone.
    contrast: line(
      'plain',
      'Words stand out from the ground under them.',
      'One word in five has less contrast than 4.5 to 1.',
      'One in a hundred.',
      ['pale_words', 0.2, 0.01],
    ),
    keys: line(
      'nameless',
      'The keyboard reaches every control, and each has a name and shows when it is the one.',
      '60% of them.',
      '98%.',
      ['keys', 0.6, 0.98],
    ),
    targets: line(
      'tiny',
      'On a phone, controls are large enough for a thumb.',
      'Half of them are smaller than 44 px.',
      'One in twenty.',
      ['small_targets', 0.5, 0.05],
    ),
    phone: line(
      'inflated',
      'It works as well in the hand.',
      'The desktop page squeezed: sideways scroll, controls over the work.',
      'The same job in one column, the work first.',
    ),

    // What a person can do here at all.
    jobs: line(
      'nameless',
      'People can do here what they came for.',
      'Half of the jobs of this page.',
      'All of them.',
      ['jobs', 0.5, 1],
    ),
    job_presses: line(
      'nameless',
      'How many presses a job takes.',
      'Five on average.',
      'One or two.',
      ['job_presses', 5, 1.5],
    ),
  },
}
