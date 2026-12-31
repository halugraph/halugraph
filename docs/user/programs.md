# Programs

**atto** is a small language in which a program is a graph and a text at the same time. halugraph shows atto programs: you see
what depends on what, which type everything has, and what each function needs. You can look at a program here, not change it.

You do not have to write one to see this. These examples come with halugraph and are not part of your project:

* [same](atto:example:same) — one small function, used with a whole number, a fraction and "maybe nothing"
* [tour](atto:example:tour) — a bit of everything
* [synth](atto:example:synth) — a small synthesizer in seven functions
* [errors](atto:example:errors) — six mistakes, and how they are shown

The command palette (`Ctrl+Shift+P`) has **Open an example atto program**, too.

## Your own programs

Programs are files in the folder `atto/` of your project: `atto/audio/env.atto` is the program `audio/env`. Ask the agent for one, or
write it in your own editor. The folder is not there until the first file is. The files are saved to git with everything else.

As soon as there is a file, the [Explorer](editor.md#explorer) has one more section, **Programs**. Double-click a program to open it, or type part of
its name after `Ctrl+P`. The functions of the programs that are open are found there, too. In the [simple view](editor.md#simple-view) and [on a phone](editor.md#on-a-phone) programs are under **Graph**.

When the file changes, the drawing follows. A renamed file keeps its tab. A deleted one says *Program not found*, and is shown again when it comes back.

## Reading the drawing

* Each **function** is a card, in the order of the file. Open it with its triangle, with `Enter`, or zoom in on it.
* Inside, each line is a box, with its line number in the file at the left. Order runs down. A **wire** leads from the line that makes a value to the word that reads it. If a value is read in many places,
  its name is coloured instead: select it, and all places light up.
* A **call** opens in place, below its line. Or open the function **in a tab**; the path at the top leads back.
* A function that takes any type says what it **needs**, for example *x == 3 must work*. Select a need to see which line asks for it.
* **Show types for** lets you choose one use of the function. All types then are the ones of that use. The file does not change.
* An **error** is red at the exact place. Select it to read why, and which lines brought it about. Errors of programs are only shown here, not in **Problems**.
* **to** converts a value. If it is marked, a value can get lost: select it to read more.
* The **text** of the file stands beside the drawing. What you select on one side is marked on the other.

The keys are in [Keyboard and mouse](keyboard-and-mouse.md#programs).

## When a type changes

In atto a later line can decide which type a number has. So an edit in one line can change the type in another line that nobody touched. halugraph shows
every such change above the drawing: *sum in mix was int, now float*. Click one to go there. It compares with the program as it was when this page opened it. **Seen** starts
the comparison again from now.

## When there are no types

* *Finding the types…* — the checker is at work. It runs in your browser, beside the page, so the page stays usable.
* It took **too long**: after 10 seconds the check is stopped, and the program is shown without types. **Try again** gives it a minute.
* The **checker broke down**: that is a fault of the checker, not of your program.
* Files over 256 KB, and files that are no text, are listed and not opened.

halugraph does not run atto programs, and does not turn them into an app. Your app still comes from your [graphs](concepts.md).
