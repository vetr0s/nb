"""Text before the first marker is code."""

# %% [md]
# # Iris quick look
#
# Load the *sample* data & plot it.

# %%
import sys
print("a < b")
print("careful", file=sys.stderr)
print("done")

# %%
df.groupby("species").mean()

# %% pin="figures/petal.svg"
fig = df.plot.scatter(x="petal_length", y="petal_width")

# %%
Logo()

# %% hide
token = "code kept out of reports"
print("output kept in reports")

# %% skip
fence = "```"
1 / 0

# %%

# %%
big
