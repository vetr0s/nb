# %% [md]
# # Iris quick look
# Load the sample data and plot petal sizes.

# %%
import pandas as pd
df = pd.read_csv("data/iris.csv")

# %%
df.groupby("species").mean()

# %% pin="figures/petal.svg" hide
fig = df.plot.scatter(x="petal_length", y="petal_width", logy=True)
