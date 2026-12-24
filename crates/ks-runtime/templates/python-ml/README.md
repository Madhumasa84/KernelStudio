# Python ML starter

A CPU-only logistic-regression experiment written with NumPy. It logs
metrics to KernelStudio's local experiment tracker, so you can compare runs
in the **Experiments** panel.

```bash
python train.py --lr 0.1 --epochs 50
python train.py --lr 0.01 --epochs 50 --run-name slow
```

Nothing here needs a GPU.
