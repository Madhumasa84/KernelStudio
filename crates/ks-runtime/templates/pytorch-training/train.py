"""Minimal PyTorch training loop with KernelStudio experiment tracking."""
import argparse
import os

import torch
from torch import nn

try:
    from kernelstudio import Experiment
except ImportError:
    Experiment = None


def main():
    p = argparse.ArgumentParser()
    p.add_argument("--epochs", type=int, default=20)
    p.add_argument("--lr", type=float, default=1e-3)
    p.add_argument("--batch-size", type=int, default=128)
    p.add_argument("--device", default="cuda" if torch.cuda.is_available() else "cpu")
    args = p.parse_args()

    torch.manual_seed(0)
    X = torch.randn(4096, 32)
    y = (X[:, :4].sum(dim=1) > 0).long()
    model = nn.Sequential(nn.Linear(32, 64), nn.ReLU(), nn.Linear(64, 2)).to(args.device)
    opt = torch.optim.Adam(model.parameters(), lr=args.lr)
    loss_fn = nn.CrossEntropyLoss()

    run = Experiment("pytorch-training", params=vars(args)) if Experiment else None
    for epoch in range(1, args.epochs + 1):
        perm = torch.randperm(len(X))
        total = 0.0
        for i in range(0, len(X), args.batch_size):
            idx = perm[i : i + args.batch_size]
            xb, yb = X[idx].to(args.device), y[idx].to(args.device)
            opt.zero_grad()
            loss = loss_fn(model(xb), yb)
            loss.backward()
            opt.step()
            total += loss.item() * len(idx)
        with torch.no_grad():
            acc = (model(X.to(args.device)).argmax(1).cpu() == y).float().mean().item()
        if run:
            run.log({"epoch": epoch, "loss": total / len(X), "accuracy": acc})
        print(f"epoch {epoch:3d}  loss {total / len(X):.4f}  acc {acc:.3f}")

    os.makedirs("checkpoints", exist_ok=True)
    state = {k: v.detach().cpu().contiguous() for k, v in model.state_dict().items()}
    try:
        from safetensors.torch import save_file

        path = "checkpoints/model.safetensors"
        save_file(state, path)
    except ImportError:
        path = "checkpoints/model.pt"
        torch.save(state, path)
    if run:
        run.log_artifact(path, kind="checkpoint")
        run.finish()
    print("saved", path)


if __name__ == "__main__":
    main()
