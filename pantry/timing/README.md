# How long building from source takes

The case for downloading the stack pre-built rests on what building it costs. `build_from_source.py` measures
that side: it builds the images of [the demo profile](../profiles/local-inference-demo.yaml) from source, each
from an empty build cache, and writes the machine, the download speed, every step and the total.

```sh
python3 pantry/timing/build_from_source.py --list
python3 pantry/timing/build_from_source.py --runs 3 --out pantry/timing/results/<date>-<machine>
```

It needs Python 3.10, git and Docker with buildx. The top of the script says how it measures. An image it
cannot build is named in the results with the reason and gets no time, and the profile gets no total until all
seven images have one.

| Image | State of its recipe |
| --- | --- |
| `agents.sandbox` | Alpha's own Dockerfile |
| `inference.llama-cpp`, `agents.sandbox/sockguard`, `speech.tts`, `speech.asr` | Written without reading the upstream repository, and never run |
| `search.searxng`, `knowledge.kiwix` | None yet |
| `base.alpha` | Alpha's own Dockerfile. Reported beside the profile, not in its total |

## Results

- [2026-12-25, 4-CPU cloud machine](results/2026-12-25-cloud-4cpu.md). None of the profile's seven images
  was built there:
  - `agents.sandbox` failed, because the machine's network blocks `deb.debian.org`, which the image installs
    packages from.
  - The other six were not tried, because the machine could not fetch their source. For `search.searxng` and
    `knowledge.kiwix` that is not the only gap: they have no recipe, so no machine can build them with this
    script yet.

  Alpha's own image, which is not in the profile, built in a median of 109.6 s over three builds. Not all of
  that is building: packing the finished image and loading it into Docker took 29.3 s, and `vite build`
  53.4 s. The machine is shared, so times drift: four earlier sets of three builds on it the same day, while
  the script was being fixed, had medians of 92.7, 96.1, 95.1 and 109.9 s.

A total for the profile needs three things: recipes for SearXNG and Kiwix, a first run of the four untried
ones, and a machine with open network access.
