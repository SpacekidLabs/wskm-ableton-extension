// Builds `cdparams_ext` and `cdparams_other_ext`: CDP's own cdparams /
// cdparams_other, compiled from an unmodified CDP8 source checkout with one
// addition — after the normal output they print the tables cdparams already
// loads but does not show:
//
//   EXT counts max_param=… param=… option=… vflag=… variant_param=… special=… data_in_file_only=…
//   EXT param_list   <one type code per positional param: i d I D …>
//   EXT option_list  <type code per option>     EXT option_flags  <flag letter per option>
//   EXT variant_list <'0' = bare flag, else type> EXT variant_flags <flag letter per variant>
//
// These are the authoritative command-line layouts used by importer
// (scripts/import-cdp.ts). The tools are only needed to (re)generate the
// registry; the extension never runs them.
//
//   node tools/cdparams-ext/build.mjs /path/to/CDP8      # repo root containing dev/
//
// CDP8 is LGPL-2.1 (https://github.com/ComposersDesktop/CDP8). The built
// binaries stay local (tools/cdparams-ext/bin is git-ignored).
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const cdp = resolve(process.argv[2] ?? process.env.CDP8_SRC ?? "");
const dev = join(cdp, "dev");
if (!existsSync(join(dev, "cdparams", "cdparams.c"))) {
  console.error("usage: node tools/cdparams-ext/build.mjs <CDP8 source root>  (git clone https://github.com/ComposersDesktop/CDP8)");
  process.exit(1);
}
const work = join(here, "build");
const bin = join(here, "bin");
rmSync(work, { recursive: true, force: true });
mkdirSync(join(work, "obj"), { recursive: true });
mkdirSync(bin, { recursive: true });

const cc = process.env.CC ?? "clang";
const inc = ["-I", join(dev, "newinclude"), "-I", join(dev, "include")];
const compile = (file, flags) => {
  const out = join(work, "obj", file.replace(/[\\/]/g, "_") + ".o");
  execFileSync(cc, ["-c", "-w", "-O1", ...flags, ...inc, "-o", out, join(dev, file)], { stdio: "inherit" });
  return out;
};

// Same source lists and flags as CDP8's CMake files (non-Windows).
const objs = [
  ...["cdparse/cdparse.c", ...["dzsetup", "formantsg", "mainfuncs", "parstruct", "readdata", "readfiles", "special", "tkinput", "tklib1", "tklib3", "validate", "writedata"].map((f) => `cdp2k/${f}.c`)].map((f) => compile(f, ["-Dunix"])),
  ...["sfsys", "snd", "sfdir", "osbind", "props", "ieee80"].map((f) =>
    compile(`newsfsys/${f}.c`, ["-Dunix", "-D__MAC__", "-DMAC", "-DENABLE_PVX", "-I", join(dev, "newsfsys"), "-include", "wavdefs.h"]),
  ),
  compile("pvxio2/pvfileio.c", ["-Dunix"]),
];
const lib = join(work, "libcdp.a");
execFileSync("ar", ["rcs", lib, ...objs]);

const EXT = `
static void print_ext(aplptr ap)
{
    int i;
    fprintf(stdout,"EXT counts max_param=%d param=%d option=%d vflag=%d variant_param=%d special=%d data_in_file_only=%d\\n",
        (int)ap->max_param_cnt,(int)ap->param_cnt,(int)ap->option_cnt,(int)ap->vflag_cnt,(int)ap->variant_param_cnt,(int)ap->special_data,(int)ap->data_in_file_only);
    fprintf(stdout,"EXT param_list ");
    for(i=0;i<ap->max_param_cnt;i++) fputc(ap->param_list ? ap->param_list[i] : '?',stdout);
    fprintf(stdout,"\\nEXT option_list ");
    for(i=0;i<ap->option_cnt;i++) fputc(ap->option_list ? ap->option_list[i] : '?',stdout);
    fprintf(stdout,"\\nEXT option_flags ");
    for(i=0;i<ap->option_cnt;i++) fputc(ap->option_flags ? ap->option_flags[i] : '?',stdout);
    fprintf(stdout,"\\nEXT variant_list ");
    for(i=0;i<ap->vflag_cnt;i++) fputc(ap->variant_list ? ap->variant_list[i] : '?',stdout);
    fprintf(stdout,"\\nEXT variant_flags ");
    for(i=0;i<ap->vflag_cnt;i++) fputc(ap->variant_flags ? ap->variant_flags[i] : '?',stdout);
    fprintf(stdout,"\\nEXT END\\n");
    fflush(stdout);
}
`;

function patch(rel, printCall) {
  // CDP sources use CRLF line endings; normalise so the anchors below match.
  let s = readFileSync(join(dev, rel), "utf8").replace(/\r\n/g, "\n");
  const m = s.indexOf("int main(");
  if (m < 0) throw new Error(`main() not found in ${rel}`);
  s = s.slice(0, m) + EXT + "\n" + s.slice(m);
  const j = s.indexOf(printCall);
  if (j < 0) throw new Error(`print call not found in ${rel}`);
  const close = s.indexOf("\n    }\n", j);
  if (close < 0) throw new Error(`end of print block not found in ${rel}`);
  const end = close + "\n    }\n".length;
  s = s.slice(0, end) + "    print_ext(ap);\n" + s.slice(end);
  const out = join(work, rel.split("/").pop());
  writeFileSync(out, s);
  return out;
}

const a = patch("cdparams/cdparams.c", "print_dialog_box_info(process,mode,user_paramcnt,bare_flags,ap))<0) {");
execFileSync(cc, ["-w", "-O1", "-Dunix", ...inc, "-o", join(bin, "cdparams_ext"), a, ...["display", "flagnames", "parnames"].map((f) => join(dev, "cdparams", `${f}.c`)), lib, "-lm"], { stdio: "inherit" });
const b = patch("cdparams_other/cdparams_other.c", "print_dialog_box_info2(process,mode,");
execFileSync(cc, ["-w", "-O1", "-Dunix", ...inc, "-o", join(bin, "cdparams_other_ext"), b, lib, "-lm"], { stdio: "inherit" });
console.log(`built ${join(bin, "cdparams_ext")} and cdparams_other_ext`);
