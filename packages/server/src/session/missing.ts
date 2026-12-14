// What to do about a module that a cell failed to import: an offer to install the
// package that has it, or a hint if it is one of the user's own files. It is worked
// out from the error's text, which SQLite keeps, so a replayed error gets it too.
//
// Anyone can publish a package under any free name. So a name outside PACKAGE_OF is
// worded as a guess, and modules of any Python's standard library get no offer.
import { readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import type { InstallOffer, Output } from "@nb/protocol";

/** Packages whose name differs from the module they provide. */
const PACKAGE_OF: ReadonlyMap<string, string> = new Map([
  ["sklearn", "scikit-learn"],
  ["cv2", "opencv-python"],
  ["PIL", "pillow"],
  ["yaml", "pyyaml"],
  ["distutils", "setuptools"],
]);

/** The public modules of Python 3.8 to 3.15, as a Python can lack those of another version or system. */
const STDLIB: ReadonlySet<string> = new Set(
  `abc aifc annotationlib antigravity argparse array ast asynchat asyncio asyncore atexit audioop base64 bdb binascii binhex
  bisect builtins bz2 cProfile calendar cgi cgitb chunk cmath cmd code codecs codeop collections colorsys compileall
  compression concurrent configparser contextlib contextvars copy copyreg crypt csv ctypes curses dataclasses datetime dbm
  decimal difflib dis doctest dummy_threading email encodings ensurepip enum errno faulthandler fcntl filecmp fileinput
  fnmatch formatter fractions ftplib functools gc genericpath getopt getpass gettext glob graphlib grp gzip hashlib heapq
  hmac html http idlelib imaplib imghdr imp importlib inspect io ipaddress itertools json keyword lib2to3 linecache locale
  logging lzma mailbox mailcap marshal math mimetypes mmap modulefinder msilib msvcrt multiprocessing netrc nis nntplib nt
  ntpath nturl2path numbers opcode operator optparse os ossaudiodev parser pathlib pdb pickle pickletools pipes pkgutil
  platform plistlib poplib posix posixpath pprint profile profiling pstats pty pwd py_compile pyclbr pydoc pydoc_data pyexpat
  queue quopri random re readline reprlib resource rlcompleter runpy sched secrets select selectors shelve shlex shutil
  signal site smtpd smtplib sndhdr socket socketserver spwd sqlite3 sre_compile sre_constants sre_parse ssl stat statistics
  string stringprep struct subprocess sunau symbol symtable sys sysconfig syslog tabnanny tarfile telnetlib tempfile termios
  test textwrap this threading time timeit tkinter token tokenize tomllib trace traceback tracemalloc tty turtle turtledemo
  types typing unicodedata unittest urllib uu uuid venv warnings wave weakref webbrowser winreg winsound wsgiref xdrlib xml
  xmlrpc zipapp zipfile zipimport zlib zoneinfo`.split(/\s+/),
);

/** An output as clients see it. `path` is the notebook's, relative to the project. */
export function withModuleAdvice(output: Output, project: string, path: string): Output {
  if (output.kind !== "error" || output.ename !== "ModuleNotFoundError") return output;
  // A dotted name means that its parent was found.
  const module = /^No module named '([^'.]+)'$/.exec(output.evalue)?.[1];
  if (module === undefined) return output;
  const hint = localHint(module, project, path);
  if (hint !== undefined) return { ...output, hint };
  const install = installOffer(module);
  return install === undefined ? output : { ...output, install };
}

function installOffer(module: string): InstallOffer | undefined {
  const missing = `The module ${module} isn't in this project's environment.`;
  const known = PACKAGE_OF.get(module);
  if (known !== undefined) {
    const install = `${missing} Install the package ${known} with "nb add ${known}", then`;
    // setuptools adds distutils through a .pth file, which Python only reads when it starts.
    if (module === "distutils") return { package: known, message: `${install} restart the kernel and run the cell again.`, restart: true };
    return { package: known, message: `${install} run the cell again.` };
  }
  // Package names start and end with an ASCII letter or digit.
  if (STDLIB.has(module) || !/^[a-z0-9](\w*[a-z0-9])?$/i.test(module)) return undefined;
  const guess = `Check its spelling and your local files first. nb can only guess that a package of the same name has it.`;
  return { package: module, message: `${missing} ${guess} Install the package ${module} with "nb add ${module}" if you know that this is right, then run the cell again.` };
}

/** Why cells don't find a module that is in the project folder or next to the notebook. Undefined if it is in neither. */
function localHint(module: string, project: string, path: string): string | undefined {
  const own = findModule(project, module);
  if (own !== undefined && process.env.PYTHONSAFEPATH) {
    return `Cells can't import ${own} from the project folder, because the nb server was started with PYTHONSAFEPATH set. Unset it and run "nb server stop", then open the notebook again. This stops all kernels, so their variables are lost.`;
  }
  if (own !== undefined) {
    return `${own} is in the project folder, which cells import from. If it is new, run the cell again. If not, check that sys.path still has the project folder.`;
  }
  const folder = dirname(path);
  const near = findModule(join(project, folder), module);
  if (near === undefined) return undefined;
  return `Cells import from the project folder, so they don't find ${join(folder, near)}. Move it to the project folder or add its folder to sys.path, then run the cell again.`;
}

/** The name of a module's file or folder in `folder`. Not with existsSync, as Python minds capitals and macOS doesn't. */
function findModule(folder: string, module: string): string | undefined {
  try {
    return readdirSync(folder, { withFileTypes: true }).find((e) => e.name === `${module}.py` || (e.name === module && !e.isFile()))?.name;
  } catch {
    return undefined; // the folder was deleted or can't be read, and the error must still reach the clients
  }
}
