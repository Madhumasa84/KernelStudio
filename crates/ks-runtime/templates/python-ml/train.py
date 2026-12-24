"""Logistic regression on synthetic data, tracked with KernelStudio."""
import argparse

import numpy as np

try:
    from kernelstudio import Experiment
except ImportError:  # still runs without KernelStudio installed
    Experiment = None


def make_data(n=2000, d=10, seed=0):
    rng = np.random.default_rng(seed)
    X = rng.normal(size=(n, d))
    w = rng.normal(size=d)
    y = (X @ w + 0.5 * rng.normal(size=n) > 0).astype(float)
    return X, y


def main():
    p = argparse.ArgumentParser()
    p.add_argument("--lr", type=float, default=0.1)
    p.add_argument("--epochs", type=int, default=50)
    p.add_argument("--run-name", default=None)
    args = p.parse_args()

    X, y = make_data()
    split = int(0.8 * len(X))
    Xtr, ytr, Xva, yva = X[:split], y[:split], X[split:], y[split:]
    w = np.zeros(X.shape[1])

    run = Experiment("python-ml", run_name=args.run_name, params=vars(args)) if Experiment else None
    for epoch in range(1, args.epochs + 1):
        p_tr = 1 / (1 + np.exp(-(Xtr @ w)))
        w -= args.lr * Xtr.T @ (p_tr - ytr) / len(ytr)
        loss = -np.mean(ytr * np.log(p_tr + 1e-9) + (1 - ytr) * np.log(1 - p_tr + 1e-9))
        acc = np.mean(((Xva @ w) > 0) == yva)
        if run:
            run.log({"epoch": epoch, "loss": float(loss), "val_accuracy": float(acc)})
        if epoch % 10 == 0:
            print(f"epoch {epoch:3d}  loss {loss:.4f}  val_acc {acc:.3f}")
    if run:
        run.finish()


if __name__ == "__main__":
    main()
