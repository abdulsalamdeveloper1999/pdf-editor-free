// Candidate fonts for scanned pages: the matcher picks the closest to the scan
// and edited text is written in it. Served at /fonts/<file> (vite.config.js).
// Arimo/Tinos share their shapes and widths with Arial/Times.
const G = (dir, face) => `node_modules/@expo-google-fonts/${dir}/${face}`;
const D = (f) => `node_modules/dejavu-fonts-ttf/ttf/${f}`;
const FAMILIES = [
  ["DejaVu Sans", D("DejaVuSans.ttf"), D("DejaVuSans-Bold.ttf")],
  ["DejaVu Serif", D("DejaVuSerif.ttf"), D("DejaVuSerif-Bold.ttf")],
  ["Arimo", G("arimo", "400Regular/Arimo_400Regular.ttf"), G("arimo", "700Bold/Arimo_700Bold.ttf")],
  ["Tinos", G("tinos", "400Regular/Tinos_400Regular.ttf"), G("tinos", "700Bold/Tinos_700Bold.ttf")],
  // Courier look-alike; Cousine would match closer but pdf-lib can't parse it
  ["Courier Prime", G("courier-prime", "400Regular/CourierPrime_400Regular.ttf"), G("courier-prime", "700Bold/CourierPrime_700Bold.ttf"), true],
  ["Roboto", G("roboto", "400Regular/Roboto_400Regular.ttf"), G("roboto", "700Bold/Roboto_700Bold.ttf")],
  ["Open Sans", G("open-sans", "400Regular/OpenSans_400Regular.ttf"), G("open-sans", "700Bold/OpenSans_700Bold.ttf")],
  ["Lato", G("lato", "400Regular/Lato_400Regular.ttf"), G("lato", "700Bold/Lato_700Bold.ttf")],
  // geometric sans (Avenir, Gilroy, Futura look): the others above draw J below the line
  ["Montserrat", G("montserrat", "400Regular/Montserrat_400Regular.ttf"), G("montserrat", "700Bold/Montserrat_700Bold.ttf")],
  ["Noto Serif", G("noto-serif", "400Regular/NotoSerif_400Regular.ttf"), G("noto-serif", "700Bold/NotoSerif_700Bold.ttf")],
];

// [{ family, bold, mono, file, src }] — file is the served name, src the package path
export const FONTS = FAMILIES.flatMap(([family, regular, bold, mono = false]) =>
  [regular, bold].map((src, i) => ({
    family,
    bold: i === 1,
    mono,
    file: src.split("/").pop(),
    src,
  })),
);
