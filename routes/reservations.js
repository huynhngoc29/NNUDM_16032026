var express = require("express");
var router = express.Router();
let mongoose = require("mongoose");

let reservationModel = require("../schemas/reservations");
let cartModel = require("../schemas/cart");
let inventoryModel = require("../schemas/inventories");
let productModel = require("../schemas/products");
let { checkLogin } = require("../utils/authHandler.js");

function getExpiredAt() {
  return new Date(Date.now() + 15 * 60 * 1000);
}

async function releaseReservedItems(items, session) {
  for (const item of items) {
    let inventory = await inventoryModel
      .findOne({
        product: item.product,
      })
      .session(session);
    if (!inventory) {
      continue;
    }
    inventory.reserved = Math.max(0, inventory.reserved - item.quantity);
    await inventory.save({ session });
  }
}

async function upsertReservationFromItems(userId, rawItems, session) {
  if (!Array.isArray(rawItems) || rawItems.length === 0) {
    throw new Error("Danh sach san pham khong hop le");
  }

  let quantityByProduct = new Map();
  for (const item of rawItems) {
    if (!item || !item.product || !item.quantity || item.quantity <= 0) {
      throw new Error("San pham hoac so luong khong hop le");
    }

    let productId = String(item.product);
    if (!mongoose.Types.ObjectId.isValid(productId)) {
      throw new Error("San pham khong hop le");
    }

    let currentQuantity = quantityByProduct.get(productId) || 0;
    quantityByProduct.set(productId, currentQuantity + Number(item.quantity));
  }

  let reservation = await reservationModel
    .findOne({ user: userId })
    .session(session);

  if (
    reservation &&
    reservation.status === "actived" &&
    reservation.items.length > 0
  ) {
    await releaseReservedItems(reservation.items, session);
  }

  let items = [];
  let totalAmount = 0;

  for (const [productId, quantity] of quantityByProduct.entries()) {
    let product = await productModel.findById(productId).session(session);
    if (!product || product.isDeleted) {
      throw new Error("San pham khong hop le");
    }

    let inventory = await inventoryModel
      .findOne({ product: product._id })
      .session(session);
    if (!inventory) {
      throw new Error("Khong tim thay ton kho san pham");
    }

    let available = inventory.stock - inventory.reserved;
    if (available < quantity) {
      throw new Error("So luong ton kho khong du");
    }

    inventory.reserved += quantity;
    await inventory.save({ session });

    let subtotal = product.price * quantity;
    totalAmount += subtotal;

    items.push({
      product: product._id,
      quantity: quantity,
      price: product.price,
      subtotal: subtotal,
    });
  }

  if (!reservation) {
    reservation = new reservationModel({
      user: userId,
      items: items,
      totalAmount: totalAmount,
      status: "actived",
      ExpiredAt: getExpiredAt(),
    });
  } else {
    reservation.items = items;
    reservation.totalAmount = totalAmount;
    reservation.status = "actived";
    reservation.ExpiredAt = getExpiredAt();
  }

  await reservation.save({ session });
  return reservation;
}

router.get("/", checkLogin, async function (req, res, next) {
  let userId = req.userId;
  let reservations = await reservationModel
    .find({
      user: userId,
    })
    .populate({
      path: "items.product",
      select: "title price images",
    })
    .sort({
      createdAt: -1,
    });
  res.send(reservations);
});

router.get("/:id", checkLogin, async function (req, res, next) {
  try {
    let userId = req.userId;
    let id = req.params.id;

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(404).send({
        message: "id not found",
      });
    }

    let reservation = await reservationModel
      .findOne({
        _id: id,
        user: userId,
      })
      .populate({
        path: "items.product",
        select: "title price images",
      });

    if (!reservation) {
      return res.status(404).send({
        message: "id not found",
      });
    }

    res.send(reservation);
  } catch (error) {
    res.status(404).send({
      message: "id not found",
    });
  }
});

router.post("/create", checkLogin, async function (req, res, next) {
  let userId = req.userId;
  let session = await mongoose.startSession();
  session.startTransaction();
  try {
    let cart = await cartModel
      .findOne({
        user: userId,
      })
      .populate({
        path: "items.product",
        select: "price isDeleted",
      })
      .session(session);

    if (!cart || !cart.items || cart.items.length === 0) {
      throw new Error("Gio hang trong");
    }

    let existedReservation = await reservationModel
      .findOne({
        user: userId,
        status: "actived",
      })
      .session(session);

    if (existedReservation && existedReservation.items.length > 0) {
      await releaseReservedItems(existedReservation.items, session);
    }

    let items = [];
    let totalAmount = 0;

    for (const cartItem of cart.items) {
      if (!cartItem.product || cartItem.product.isDeleted) {
        throw new Error("San pham khong hop le");
      }

      let inventory = await inventoryModel
        .findOne({
          product: cartItem.product._id,
        })
        .session(session);

      if (!inventory) {
        throw new Error("Khong tim thay ton kho san pham");
      }

      let available = inventory.stock - inventory.reserved;
      if (available < cartItem.quantity) {
        throw new Error("So luong ton kho khong du");
      }

      inventory.reserved += cartItem.quantity;
      await inventory.save({ session });

      let price = cartItem.product.price;
      let subtotal = price * cartItem.quantity;
      totalAmount += subtotal;

      items.push({
        product: cartItem.product._id,
        quantity: cartItem.quantity,
        price: price,
        subtotal: subtotal,
      });
    }

    let reservation = await reservationModel
      .findOne({
        user: userId,
      })
      .session(session);

    if (!reservation) {
      reservation = new reservationModel({
        user: userId,
        items: items,
        totalAmount: totalAmount,
        status: "actived",
        ExpiredAt: getExpiredAt(),
      });
    } else {
      reservation.items = items;
      reservation.totalAmount = totalAmount;
      reservation.status = "actived";
      reservation.ExpiredAt = getExpiredAt();
    }

    await reservation.save({ session });
    await session.commitTransaction();
    session.endSession();

    let populated = await reservationModel.findById(reservation._id).populate({
      path: "items.product",
      select: "title price images",
    });
    res.send(populated);
  } catch (error) {
    await session.abortTransaction();
    session.endSession();
    res.status(400).send({
      message: error.message,
    });
  }
});

router.post("/reserveACart", checkLogin, async function (req, res, next) {
  let userId = req.userId;
  let session = await mongoose.startSession();
  session.startTransaction();

  try {
    let cart = await cartModel
      .findOne({ user: userId })
      .populate({
        path: "items.product",
        select: "price isDeleted",
      })
      .session(session);

    if (!cart || !cart.items || cart.items.length === 0) {
      throw new Error("Gio hang trong");
    }

    let cartItems = cart.items.map((cartItem) => ({
      product: cartItem.product?._id,
      quantity: cartItem.quantity,
    }));

    let reservation = await upsertReservationFromItems(
      userId,
      cartItems,
      session,
    );

    await session.commitTransaction();
    session.endSession();

    let populated = await reservationModel.findById(reservation._id).populate({
      path: "items.product",
      select: "title price images",
    });
    res.send(populated);
  } catch (error) {
    await session.abortTransaction();
    session.endSession();
    res.status(400).send({ message: error.message });
  }
});

router.post("/reserveItems", checkLogin, async function (req, res, next) {
  let userId = req.userId;
  let session = await mongoose.startSession();
  session.startTransaction();

  try {
    let requestItems = Array.isArray(req.body) ? req.body : req.body.items;
    let reservation = await upsertReservationFromItems(
      userId,
      requestItems,
      session,
    );

    await session.commitTransaction();
    session.endSession();

    let populated = await reservationModel.findById(reservation._id).populate({
      path: "items.product",
      select: "title price images",
    });
    res.send(populated);
  } catch (error) {
    await session.abortTransaction();
    session.endSession();
    res.status(400).send({ message: error.message });
  }
});

router.post("/pay", checkLogin, async function (req, res, next) {
  let userId = req.userId;
  let session = await mongoose.startSession();
  session.startTransaction();

  try {
    let reservation = await reservationModel
      .findOne({
        user: userId,
        status: "actived",
      })
      .session(session);

    if (!reservation) {
      throw new Error("Khong co reservation dang hoat dong");
    }

    if (reservation.ExpiredAt && reservation.ExpiredAt.getTime() < Date.now()) {
      throw new Error("Reservation da het han");
    }

    for (const item of reservation.items) {
      let inventory = await inventoryModel
        .findOne({
          product: item.product,
        })
        .session(session);

      if (!inventory) {
        throw new Error("Khong tim thay ton kho san pham");
      }

      if (
        inventory.reserved < item.quantity ||
        inventory.stock < item.quantity
      ) {
        throw new Error("Ton kho khong hop le de thanh toan");
      }

      inventory.stock -= item.quantity;
      inventory.reserved -= item.quantity;
      inventory.soldCount += item.quantity;
      await inventory.save({ session });
    }

    reservation.status = "paid";
    await reservation.save({ session });

    let cart = await cartModel
      .findOne({
        user: userId,
      })
      .session(session);
    if (cart) {
      cart.items = [];
      await cart.save({ session });
    }

    await session.commitTransaction();
    session.endSession();
    res.send(reservation);
  } catch (error) {
    await session.abortTransaction();
    session.endSession();
    res.status(400).send({
      message: error.message,
    });
  }
});

router.post("/cancel", checkLogin, async function (req, res, next) {
  let userId = req.userId;
  let session = await mongoose.startSession();
  session.startTransaction();

  try {
    let reservation = await reservationModel
      .findOne({
        user: userId,
        status: "actived",
      })
      .session(session);

    if (!reservation) {
      throw new Error("Khong co reservation dang hoat dong");
    }

    await releaseReservedItems(reservation.items, session);

    reservation.status = "cancelled";
    reservation.ExpiredAt = new Date();
    await reservation.save({ session });

    await session.commitTransaction();
    session.endSession();
    res.send(reservation);
  } catch (error) {
    await session.abortTransaction();
    session.endSession();
    res.status(400).send({
      message: error.message,
    });
  }
});

router.post("/cancelReserve/:id", checkLogin, async function (req, res, next) {
  let userId = req.userId;
  let id = req.params.id;

  if (!mongoose.Types.ObjectId.isValid(id)) {
    return res.status(404).send({ message: "id not found" });
  }

  let session = await mongoose.startSession();
  session.startTransaction();

  try {
    let reservation = await reservationModel
      .findOne({
        _id: id,
        user: userId,
        status: "actived",
      })
      .session(session);

    if (!reservation) {
      throw new Error("Khong co reservation dang hoat dong");
    }

    await releaseReservedItems(reservation.items, session);

    reservation.status = "cancelled";
    reservation.ExpiredAt = new Date();
    await reservation.save({ session });

    await session.commitTransaction();
    session.endSession();
    res.send(reservation);
  } catch (error) {
    await session.abortTransaction();
    session.endSession();
    res.status(400).send({ message: error.message });
  }
});

module.exports = router;
